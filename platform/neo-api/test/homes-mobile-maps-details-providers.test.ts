import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { homesAreaCatalog } from "../src/homes/mobile-maps-details/area-catalog";
import { homesPublicAreaFor } from "../src/homes/mobile-maps-details/location";
import { homesNearbyAmenities } from "../src/homes/mobile-maps-details/amenities";
import { homesRouteEstimate } from "../src/homes/mobile-maps-details/distance";
import { homesGreatCircleDistanceKm, homesCoordinateInTile, homesLooksLikeExactStreetAddress, homesTileCoordinateAt } from "../src/homes/mobile-maps-details/geo";
import { createGoogleRoutingAdapter, createOsrmRoutingAdapter, createOpenRouteServiceRoutingAdapter } from "../src/homes/mobile-maps-details/providers/routing";
import { createGooglePlacesAmenitiesAdapter, createOverpassAmenitiesAdapter } from "../src/homes/mobile-maps-details/providers/amenities";
import { homesProviderFetchJson } from "../src/homes/mobile-maps-details/providers/http";
import { homesMapsProvidersFromEnv } from "../src/homes/mobile-maps-details/providers/registry";
import { homesMapTile } from "../src/homes/mobile-maps-details/tiles";
import { homesMapsProviders } from "../src/homes/mobile-maps-details/providers/instance";

type StubRequest = { url: string; method: string; body: string };

async function startStub(handler: (request: StubRequest) => { status: number; body: string; contentType?: string }): Promise<{ url: string; requests: StubRequest[]; close: () => Promise<void> }> {
  const requests: StubRequest[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry = { url: req.url ?? "", method: req.method ?? "GET", body: Buffer.concat(chunks).toString("utf8") };
      requests.push(entry);
      const outcome = handler(entry);
      res.writeHead(outcome.status, { "content-type": outcome.contentType ?? "application/json" });
      res.end(outcome.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("MD-43 the OSRM adapter reads a real route answer and asks for no geometry", async () => {
  const stub = await startStub(() => ({
    status: 200,
    body: JSON.stringify({ code: "Ok", routes: [{ distance: 4213.7, duration: 512.4, geometry: "should-never-be-requested" }] }),
  }));
  try {
    const adapter = createOsrmRoutingAdapter({
      baseUrlByMode: { driving: `${stub.url}/routed-car` },
      userAgent: "NeoHomesMobile/1.0 (test)",
    });
    const result = await adapter.computeRoute({
      originLatitude: 9.0765,
      originLongitude: 7.3986,
      destinationLatitude: 9.11,
      destinationLongitude: 7.405,
      travelMode: "driving",
      now: "2026-10-21T10:00:00.000Z",
    });
    assert.equal(result.status, "ok");
    assert.equal(result.distanceMeters, 4213.7);
    assert.equal(result.durationSeconds, 512.4);
    assert.equal(result.travelMode, "driving");
    assert.equal(result.provider, "osrm");
    assert.match(result.attribution, /OSRM/);
    assert.match(result.attribution, /OpenStreetMap/);
    assert.equal(result.observedAt, "2026-10-21T10:00:00.000Z");
    assert.ok(Date.parse(result.freshUntil) > Date.parse(result.observedAt));
    assert.equal(stub.requests.length, 1);
    assert.match(stub.requests[0]!.url, /\/routed-car\/route\/v1\/driving\/7\.3986,9\.0765;7\.405,9\.11/);
    assert.match(stub.requests[0]!.url, /overview=false/);
  } finally {
    await stub.close();
  }
});

test("many homes in one request is off by default and never used on a shared public OSRM server", () => {
  const batched = (env: Record<string, string>) => homesMapsProvidersFromEnv(env).routing?.batchTravelModes ?? [];
  const own = { HOMES_MAPS_OSRM_DRIVING_URL: "http://osrm.internal:5000/car" };
  assert.deepEqual(batched(own), []);
  assert.deepEqual(batched({ HOMES_MAPS_OSRM_TABLE_ENABLED: "true" }), []);
  assert.deepEqual(batched({ HOMES_MAPS_OSRM_TABLE_ENABLED: "true", ...own }), ["driving"], "walking still uses the public server");
  for (const host of ["routing.openstreetmap.de", "ROUTING.openstreetmap.de:443", "router.project-osrm.org", "map.project-osrm.org", "routing.openstreetmap.de.", "router.project-osrm.org.:443"]) {
    assert.deepEqual(batched({ HOMES_MAPS_OSRM_TABLE_ENABLED: "true", HOMES_MAPS_OSRM_DRIVING_URL: `https://${host}/routed-car`, HOMES_MAPS_OSRM_WALKING_URL: `https://${host}/routed-foot` }), [], host);
  }
  assert.deepEqual(batched({ HOMES_MAPS_OSRM_TABLE_ENABLED: "true", HOMES_MAPS_GOOGLE_API_KEY: "server-side-test-key" }), []);
});

test("the shared public OSRM server is still asked at most once in 1.1 seconds", async () => {
  const askedAt: number[] = [];
  const adapter = createOsrmRoutingAdapter({ baseUrlByMode: { driving: "https://routing.openstreetmap.de/routed-car" }, userAgent: "NeoHomesMobile/1.0 (test)",
    fetchImpl: async () => { askedAt.push(Date.now()); return new Response(JSON.stringify({ code: "Ok", routes: [{ distance: 1000, duration: 120 }] })); } });
  const ask = () => adapter.computeRoute({ originLatitude: 9, originLongitude: 7, destinationLatitude: 9.1, destinationLongitude: 7.1, travelMode: "driving" });
  await Promise.all([ask(), ask(), ask()]);
  // A timer may fire a few milliseconds early by the wall clock.
  assert.ok(askedAt[1]! - askedAt[0]! >= 1_080 && askedAt[2]! - askedAt[1]! >= 1_080, askedAt.join(", "));
});

test("in the line for the shared public server a page goes before a refresh, and a refresh before background measuring", async () => {
  const asked: string[] = [];
  const askedAt: number[] = [];
  const options = (name: string) => ({ userAgent: "NeoHomesMobile/1.0 (test)", fetchImpl: async () => { asked.push(name); askedAt.push(Date.now()); return new Response(JSON.stringify({ code: "Ok", routes: [{ distance: 1000, duration: 120 }] })); } });
  const osrm = "routing.openstreetmap.de";
  const ask = async (name: string, host: string, priority?: "refresh" | "background") => ({ ok: (await createOsrmRoutingAdapter({ baseUrlByMode: { driving: `https://${host}/routed-car` }, ...options(name) })
    .computeRoute({ originLatitude: 9, originLongitude: 7, destinationLatitude: 9.1, destinationLongitude: 7.1, travelMode: "driving", ...(priority ? { priority } : {}) })).status === "ok" });
  // Ten searches measuring in the background used to fill the line for eleven seconds, so a page failed at once.
  const background = Array.from({ length: 10 }, (_, index) => ask(`background-${index}`, osrm, "background"));
  const refresh = ask("refresh", `${osrm}.`, "refresh");
  const pages = [homesProviderFetchJson("https://nominatim.openstreetmap.org/search", undefined, options("page-1")), ask("page-2", `${osrm}.`)];
  assert.deepEqual((await Promise.all([...pages, refresh])).map((outcome) => outcome.ok), [true, true, true]);
  assert.deepEqual(asked.filter((name) => !name.startsWith("background-0")).slice(0, 3), ["page-1", "page-2", "refresh"]);
  assert.ok((await Promise.all(background)).every((outcome) => outcome.ok), "background requests wait, they do not fail");
  assert.deepEqual(asked.filter((name) => name.startsWith("background")), background.map((_, index) => `background-${index}`));
  for (let index = 1; index < askedAt.length; index += 1) assert.ok(askedAt[index]! - askedAt[index - 1]! >= 1_080, "a trailing dot in the host name does not get past the spacing");
});

test("a clock that is set back does not stop the line for the shared public server", async () => {
  const ask = () => homesProviderFetchJson("https://nominatim.openstreetmap.org/x", undefined, { userAgent: "NeoHomesMobile/1.0 (test)", fetchImpl: async () => new Response("{}") });
  assert.ok((await ask()).ok);
  const real = Date.now;
  const started = performance.now();
  Date.now = () => real() - 6_000;
  try { assert.ok((await ask()).ok); } finally { Date.now = real; }
  assert.ok(performance.now() - started < 3_000, "the wait for one turn is 1.1 seconds, not the size of the jump");
});

test("the services tell a refusal from a fault, and a fault from a home without a road", async () => {
  const from = { originLatitude: 9, originLongitude: 7, destinationLatitude: 9.1, destinationLongitude: 7.1, travelMode: "driving" as const };
  const ask = async (status: number, body: unknown) => {
    const options = { userAgent: "NeoHomesMobile/1.0 (test)", apiKey: "server-side-test-key", fetchImpl: async () => new Response(JSON.stringify(body), { status }) };
    const osrm = createOsrmRoutingAdapter({ ...options, baseUrlByMode: { driving: "https://osrm.internal/car" }, tableModes: ["driving"] });
    const [table] = await osrm.computeRoutes!({ ...from, destinations: [{ latitude: 9.1, longitude: 7.1 }] });
    return [await osrm.computeRoute(from), table!, await createGoogleRoutingAdapter(options).computeRoute(from), await createOpenRouteServiceRoutingAdapter(options).computeRoute(from)].map((answer) => answer.failure);
  };
  for (const status of [401, 403, 429]) assert.deepEqual(await ask(status, {}), ["busy", "busy", "busy", "busy"], String(status));
  assert.deepEqual(await ask(503, {}), ["down", "down", "down", "down"]);
  // openrouteservice answers 404 when there is no road near a home. For the others it means a wrong address.
  assert.deepEqual(await ask(404, {}), ["down", "down", "down", undefined]);
  // For one home a 400 says that this home has no road. For a batch it says nothing about the single homes, so they are asked one by one.
  assert.deepEqual(await ask(400, { code: "NoRoute" }), [undefined, "down", undefined, undefined]);
  assert.deepEqual((await ask(200, { code: "InvalidUrl", error: { message: "no" } })).slice(0, 3), ["down", "down", "down"]);
  assert.equal((await ask(200, { code: "NoRoute", routes: [] }))[0], undefined);
  assert.equal((await ask(200, { code: "NoSegment", routes: [] }))[0], undefined);
});

test("a page still gets an answer at once when the line of pages is too long", async () => {
  const ask = () => homesProviderFetchJson("https://nominatim.openstreetmap.org/x", undefined, { userAgent: "NeoHomesMobile/1.0 (test)", fetchImpl: async () => new Response("{}") });
  const pages = Array.from({ length: 10 }, ask);
  const started = Date.now();
  const last = await pages[9]!;
  assert.ok(!last.ok && /busy/.test(last.message) && Date.now() - started < 500);
  await Promise.all(pages);
});

test("MD-43 the OSRM adapter reports a missing route as unavailable and never invents a distance", async () => {
  const stub = await startStub(() => ({ status: 200, body: JSON.stringify({ code: "NoRoute", routes: [] }) }));
  try {
    const adapter = createOsrmRoutingAdapter({ baseUrlByMode: { driving: `${stub.url}/routed-car` }, userAgent: "NeoHomesMobile/1.0 (test)" });
    const result = await adapter.computeRoute({
      originLatitude: 9.0765, originLongitude: 7.3986, destinationLatitude: 6.428, destinationLongitude: 3.421, travelMode: "driving",
    });
    assert.equal(result.status, "unavailable");
    assert.equal(result.distanceMeters, undefined);
    assert.equal(result.durationSeconds, undefined);
    assert.match(result.reason ?? "", /No route/i);
  } finally {
    await stub.close();
  }
});

test("MD-43 a travel mode the provider does not publish stays unavailable", async () => {
  const adapter = createOsrmRoutingAdapter({ baseUrlByMode: { driving: "https://example.invalid/routed-car" }, userAgent: "NeoHomesMobile/1.0 (test)" });
  const result = await adapter.computeRoute({
    originLatitude: 9.0765, originLongitude: 7.3986, destinationLatitude: 9.11, destinationLongitude: 7.405, travelMode: "transit",
  });
  assert.equal(result.status, "unavailable");
  assert.match(result.reason ?? "", /does not publish transit/i);
  assert.equal(result.distanceMeters, undefined);
});

test("MD-43 a provider failure is a provider error, not a zero distance", async () => {
  const stub = await startStub(() => ({ status: 503, body: JSON.stringify({ error: "busy" }) }));
  try {
    const adapter = createOsrmRoutingAdapter({ baseUrlByMode: { walking: `${stub.url}/routed-foot` }, userAgent: "NeoHomesMobile/1.0 (test)" });
    const result = await adapter.computeRoute({
      originLatitude: 9.0765, originLongitude: 7.3986, destinationLatitude: 9.11, destinationLongitude: 7.405, travelMode: "walking",
    });
    assert.equal(result.status, "provider_error");
    assert.equal(result.distanceMeters, undefined);
  } finally {
    await stub.close();
  }
});

test("MD-43 an unreachable provider is unavailable rather than an error", async () => {
  const adapter = createOsrmRoutingAdapter({ baseUrlByMode: { driving: "http://127.0.0.1:1/routed-car" }, userAgent: "NeoHomesMobile/1.0 (test)" });
  const result = await adapter.computeRoute({
    originLatitude: 9.0765, originLongitude: 7.3986, destinationLatitude: 9.11, destinationLongitude: 7.405, travelMode: "driving",
  });
  assert.equal(result.status, "unavailable");
  assert.equal(result.distanceMeters, undefined);
});

test("MD-43 the Google Routes adapter reads distance and duration and keeps the key on the request", async () => {
  const stub = await startStub(() => ({
    status: 200,
    body: JSON.stringify({ routes: [{ distanceMeters: 8123, duration: "734s" }] }),
  }));
  try {
    const adapter = createGoogleRoutingAdapter({ apiKey: "server-side-test-key", userAgent: "NeoHomesMobile/1.0 (test)", endpoint: `${stub.url}/computeRoutes` });
    const result = await adapter.computeRoute({
      originLatitude: 9.0765, originLongitude: 7.3986, destinationLatitude: 6.428, destinationLongitude: 3.421, travelMode: "transit", now: "2026-10-21T10:00:00.000Z",
    });
    assert.equal(result.status, "ok");
    assert.equal(result.distanceMeters, 8123);
    assert.equal(result.durationSeconds, 734);
    assert.equal(result.travelMode, "transit");
    assert.equal(stub.requests[0]?.method, "POST");
    assert.match(String(stub.requests[0]?.body ?? ""), /"travelMode":"TRANSIT"/);
  } finally {
    await stub.close();
  }
});

test("MD-43 the openrouteservice adapter reads its own answer shape", async () => {
  const stub = await startStub(() => ({
    status: 200,
    body: JSON.stringify({ features: [{ properties: { summary: { distance: 5300.5, duration: 640.2 } } }] }),
  }));
  try {
    const adapter = createOpenRouteServiceRoutingAdapter({ apiKey: "server-side-test-key", userAgent: "NeoHomesMobile/1.0 (test)", endpoint: `${stub.url}/directions` });
    const result = await adapter.computeRoute({
      originLatitude: 9.0765, originLongitude: 7.3986, destinationLatitude: 9.11, destinationLongitude: 7.405, travelMode: "driving",
    });
    assert.equal(result.status, "ok");
    assert.equal(result.distanceMeters, 5300.5);
    assert.equal(result.durationSeconds, 640.2);
    assert.match(stub.requests[0]!.url, /\/directions\/driving-car\?start=7\.3986,9\.0765&end=7\.405,9\.11/);
  } finally {
    await stub.close();
  }
});

test("MD-43 the Overpass adapter reads real place tags and keeps their categories", async () => {
  const stub = await startStub(() => ({
    status: 200,
    body: JSON.stringify({
      elements: [
        { type: "node", id: 1, lat: 9.078, lon: 7.4, tags: { amenity: "hospital", name: "Gwarinpa General Hospital" } },
        { type: "way", id: 2, center: { lat: 9.081, lon: 7.401 }, tags: { shop: "supermarket", name: "Shoprite Gwarinpa" } },
        { type: "node", id: 3, lat: 9.09, lon: 7.41, tags: { amenity: "bench", name: "A bench" } },
        { type: "node", id: 4, lat: 9.09, lon: 7.41, tags: { amenity: "school" } },
      ],
    }),
  }));
  try {
    const adapter = createOverpassAmenitiesAdapter({ endpoint: `${stub.url}/interpreter`, userAgent: "NeoHomesMobile/1.0 (test)" });
    const result = await adapter.searchNearby({ latitude: 9.0765, longitude: 7.3986, radiusMeters: 1500, limit: 10, now: "2026-10-21T10:00:00.000Z" });
    assert.equal(result.status, "ok");
    assert.equal(result.candidates.length, 2);
    assert.equal(result.candidates[0]?.name, "Gwarinpa General Hospital");
    assert.equal(result.candidates[0]?.category, "healthcare");
    assert.equal(result.candidates[1]?.category, "groceries");
    assert.match(result.attribution, /OpenStreetMap/);
    const sentQuery = decodeURIComponent(stub.requests[0]!.body);
    assert.match(sentQuery, /around:1500,9\.0765,7\.3986/);
    assert.match(sentQuery, /hospital/);
  } finally {
    await stub.close();
  }
});

test("MD-13 the Google Places adapter maps place types to Homes categories", async () => {
  const stub = await startStub(() => ({
    status: 200,
    body: JSON.stringify({
      places: [
        { id: "place-1", displayName: { text: "Wuse Pharmacy" }, location: { latitude: 9.08, longitude: 7.4 }, types: ["pharmacy", "health"] },
        { id: "place-2", displayName: { text: "Mystery" }, location: { latitude: 9.081, longitude: 7.401 }, types: ["hair_care"] },
      ],
    }),
  }));
  try {
    const adapter = createGooglePlacesAmenitiesAdapter({ apiKey: "server-side-test-key", userAgent: "NeoHomesMobile/1.0 (test)", endpoint: `${stub.url}/places:searchNearby` });
    const result = await adapter.searchNearby({ latitude: 9.0765, longitude: 7.3986, radiusMeters: 1200 });
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0]?.category, "healthcare");
    assert.match(result.attribution, /Google/);
  } finally {
    await stub.close();
  }
});

test("MD-43 the default provider set needs no key and publishes driving and walking routes", () => {
  const providers = homesMapsProvidersFromEnv({});
  assert.ok(providers.routing);
  assert.equal(providers.routing.provider, "osrm");
  assert.deepEqual([...providers.routing.supportedTravelModes].sort(), ["driving", "walking"]);
  assert.ok(providers.amenities);
  assert.equal(providers.amenities.provider, "overpass");
  assert.ok(providers.tiles);
  assert.match(providers.tiles.tileUrlTemplate, /\{z\}\/\{x\}\/\{y\}/);
  assert.match(providers.tiles.attribution, /OpenStreetMap/);
});

test("MD-43 a Google key upgrades the provider set and keeps transit available", () => {
  const providers = homesMapsProvidersFromEnv({ HOMES_MAPS_GOOGLE_API_KEY: "server-side-test-key" });
  assert.equal(providers.routing?.provider, "google_routes");
  assert.deepEqual([...providers.routing!.supportedTravelModes].sort(), ["driving", "transit", "walking"]);
  assert.equal(providers.amenities?.provider, "google_places");
});

test("MD-43 straight-line distance is a great-circle measurement and is not a route", () => {
  const maitamaToVictoria = homesGreatCircleDistanceKm({ latitude: 9.0855, longitude: 7.49 }, { latitude: 6.428, longitude: 3.421 });
  assert.ok(maitamaToVictoria > 500 && maitamaToVictoria < 580, `unexpected distance ${maitamaToVictoria}`);
  assert.equal(homesGreatCircleDistanceKm({ latitude: 9.0855, longitude: 7.49 }, { latitude: 9.0855, longitude: 7.49 }), 0);
});

test("MD-05 a tap on a tile maps back to the coordinate under it", () => {
  const coordinate = { latitude: 9.0765, longitude: 7.3986 };
  const tile = homesTileCoordinateAt(coordinate, 14);
  const back = homesCoordinateInTile(tile, 0.5, 0.5);
  assert.ok(Math.abs(back.latitude - coordinate.latitude) < 0.01);
  assert.ok(Math.abs(back.longitude - coordinate.longitude) < 0.01);
});

test("MD-20 a public area label may not read as an exact street address", () => {
  assert.equal(homesLooksLikeExactStreetAddress("Gwarinpa"), false);
  assert.equal(homesLooksLikeExactStreetAddress("Lekki Phase 1"), false);
  assert.equal(homesLooksLikeExactStreetAddress("12 Ozumba Mbadiwe Avenue"), true);
  assert.equal(homesLooksLikeExactStreetAddress("Plot 14, Gwarinpa"), true);
});


test("MD-43 malformed routing numbers and null payloads never become a zero-distance route", async () => {
  for (const payload of [null, { code: "Ok", routes: [{ distance: null, duration: null }] }]) {
    const stub = await startStub(() => ({ status: 200, body: JSON.stringify(payload) }));
    try {
      const adapter = createOsrmRoutingAdapter({ baseUrlByMode: { driving: stub.url }, userAgent: "NeoHomesMobile/1.0 (test)" });
      const result = await adapter.computeRoute({ originLatitude: 9, originLongitude: 7, destinationLatitude: 9.1, destinationLongitude: 7.1, travelMode: "driving" });
      assert.notEqual(result.status, "ok");
      assert.equal(result.distanceMeters, undefined);
      assert.equal(result.durationSeconds, undefined);
    } finally { await stub.close(); }
  }
});

test("MD-43 Google driving requests use documented traffic option and geometry-free field mask", async () => {
  let sent: RequestInit | undefined;
  const adapter = createGoogleRoutingAdapter({ apiKey: "test-only-key", userAgent: "NeoHomesMobile/1.0 (test)", fetchImpl: async (_url, init) => {
    sent = init;
    return new Response(JSON.stringify({ routes: [{ distanceMeters: 2000, duration: "301s" }] }), { status: 200 });
  } });
  const result = await adapter.computeRoute({ originLatitude: 9, originLongitude: 7, destinationLatitude: 9.1, destinationLongitude: 7.1, travelMode: "driving" });
  assert.equal(result.status, "ok");
  const body = JSON.parse(String(sent?.body));
  assert.equal(body.routingPreference, "TRAFFIC_AWARE");
  assert.equal((sent?.headers as Record<string, string>)["x-goog-fieldmask"], "routes.distanceMeters,routes.duration");
  assert.equal(JSON.stringify(result).includes("test-only-key"), false);
});

test("MDP-CORR-04 malformed place members and provider errors remain errors, not empty places", async () => {
  for (const payload of [{ elements: [null] }, { remark: "Query timed out" }]) {
    const adapter = createOverpassAmenitiesAdapter({ userAgent: "NeoHomesMobile/1.0 (test)", fetchImpl: async () => new Response(JSON.stringify(payload)) });
    const result = await adapter.searchNearby({ latitude: 9, longitude: 7, radiusMeters: 1500 });
    assert.equal(result.status, "provider_error"); assert.deepEqual(result.candidates, []);
  }
  for (const payload of [{ places: [null] }, { error: { code: 429, message: "private provider payload" } }]) {
    const adapter = createGooglePlacesAmenitiesAdapter({ apiKey: "test-only-key", userAgent: "NeoHomesMobile/1.0 (test)", fetchImpl: async () => new Response(JSON.stringify(payload)) });
    const result = await adapter.searchNearby({ latitude: 9, longitude: 7, radiusMeters: 1500 });
    assert.equal(result.status, "provider_error"); assert.deepEqual(result.candidates, []);
    assert.equal(JSON.stringify(result).includes("private provider payload"), false);
  }
});


test("MDP-PRIV-05 unknown provider codes and null routes never echo raw errors", async () => {
  for (const payload of [{ code: "PRIVATE_COORDINATE_OR_KEY_MARKER", routes: [] }, { code: "Ok", routes: [null] }, { code: "Ok", routes: { length: 1 } }]) {
    const adapter = createOsrmRoutingAdapter({ baseUrlByMode: { driving: "https://local-test.invalid" }, userAgent: "NeoHomesMobile/1.0 (test)", fetchImpl: async () => new Response(JSON.stringify(payload)) });
    const result = await adapter.computeRoute({ originLatitude: 9, originLongitude: 7, destinationLatitude: 9.1, destinationLongitude: 7.1, travelMode: "driving" });
    assert.equal(result.status, "provider_error"); assert.equal(JSON.stringify(result).includes("PRIVATE_COORDINATE_OR_KEY_MARKER"), false);
  }
});

test("MD-43 a future cached observation cannot satisfy an earlier matching evaluation", async () => {
  const context = { tenantId: "clock-test", listingId: "clock-listing", subscriptionId: "clock-search", listingLatitude: 9.1, listingLongitude: 7.4, searchLatitude: 9.2, searchLongitude: 7.5 };
  let calls = 0;
  const provider = { provider: "clock-test", attribution: "Local test", supportedTravelModes: ["driving" as const], async computeRoute(input: { now?: string }) {
    calls += 1;
    const observedAt = input.now ?? new Date().toISOString();
    return { status: "ok" as const, provider: "clock-test", attribution: "Local test", travelMode: "driving" as const, distanceMeters: 1000, durationSeconds: 300, observedAt, freshUntil: new Date(Date.parse(observedAt) + 900000).toISOString(), providerReference: "local-test" };
  } };
  await homesRouteEstimate(context, "driving", provider);
  const earlier = await homesRouteEstimate(context, "driving", provider, { now: "2026-08-03T12:01:00.000Z" });
  assert.equal(calls, 2); assert.equal(earlier.observedAt, "2026-08-03T12:01:00.000Z");
});


test("MDP-REL-06 retry after a place-provider failure reaches the recovered provider", async () => {
  let calls = 0;
  const provider = { provider: "retry-test", attribution: "Local test", async searchNearby() {
    calls += 1;
    return { status: calls === 1 ? "unavailable" as const : "ok" as const, provider: "retry-test", attribution: "Local test", observedAt: new Date().toISOString(), candidates: [] };
  } };
  const context = { matchId: "retry", listingId: "retry", areaLabel: "Public area", listingLatitude: 9.1, listingLongitude: 7.4 };
  assert.equal((await homesNearbyAmenities(context, provider)).status, "unavailable");
  assert.equal((await homesNearbyAmenities(context, provider)).status, "empty");
  assert.equal(calls, 2);
});


test("S2 public maps labels suppress legacy street values in ids, catalogues and nearby responses", async () => {
  const unsafe = ["12 Secret Street", "Secret Street 12", "١٢ Secret str", "12 Secret Highway", "１２ Secret Road"];
  for (const label of unsafe) {
    const area = homesPublicAreaFor({ latitude: 9.0765, longitude: 7.3986 }, label);
    assert.equal(area.id, "unlabelled");
    assert.equal(area.label, "Area not provided");
    const nearby = await homesNearbyAmenities({ tenantId: "qa", listingId: "qa", matchId: "qa", areaLabel: label }, undefined);
    assert.equal(nearby.areaLabel, "Area unknown");
    assert.ok(!JSON.stringify({ area, nearby }).includes(label));
  }
  for (const label of ["Wuse 2", "Lekki Phase 1"]) {
    assert.equal(homesPublicAreaFor(undefined, label).label, label);
  }
  const db = { query: async () => [...unsafe, "Wuse 2", "Lekki Phase 1"].map(area_label => ({ area_label, latitude: 9.0765, longitude: 7.3986 })) };
  const catalogue = await homesAreaCatalog(db as unknown as Parameters<typeof homesAreaCatalog>[0], { tenantId: "qa", participantId: "qa" });
  assert.deepEqual(catalogue.map(area => area.label), ["Lekki Phase 1", "Wuse 2"]);
});

test("overlapping public tiles share one provider call per source and retry after failure", async (t) => {
  const providers = homesMapsProviders();
  const original = providers.tiles;
  t.after(() => { providers.tiles = original; });
  const source = (name: string) => ({
    tileUrlTemplate: `https://${name}.invalid/{z}/{x}/{y}.png`, attribution: name, userAgent: "test", maxZoom: 16,
  });
  let fail = true;
  const fetchTile = t.mock.method(globalThis, "fetch", async (url: string) => {
    if (fail) throw new Error("connection lost");
    return new Response(url, { headers: { "content-type": "image/png" } });
  });
  async function get(x: number) {
    let status = 0;
    let body = "";
    await homesMapTile({
      writeHead(code: number) { status = code; },
      end(data: Buffer | string) { body = data.toString(); },
    } as ServerResponse, 12, x, 20);
    return { status, body };
  }

  providers.tiles = source("first");
  const error = { status: 502, body: "The tile provider could not be reached." };
  assert.deepEqual(await Promise.all([get(1), get(1)]), [error, error]);
  assert.equal(fetchTile.mock.callCount(), 1);
  fail = false;
  const first = get(1);
  const duplicate = get(1);
  const neighbor = get(2);
  providers.tiles = source("second");
  const second = get(1);
  const ok = (name: string, x: number) => ({ status: 200, body: `https://${name}.invalid/12/${x}/20.png` });
  assert.deepEqual(await Promise.all([first, duplicate, neighbor, second]), [
    ok("first", 1), ok("first", 1), ok("first", 2), ok("second", 1),
  ]);
  assert.deepEqual(await get(1), ok("second", 1));
  providers.tiles = source("first");
  assert.deepEqual(await get(1), ok("first", 1));
  assert.equal(fetchTile.mock.callCount(), 4);
});
