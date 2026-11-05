import assert from "node:assert/strict";
import test from "node:test";

import { homesFindPublicPlaces } from "../src/homes/mobile-maps-details/places";
import { homesMobileMapsDetailsHandler } from "../src/homes/mobile-maps-details/handler";

test("public place lookup is bounded, Nigeria-filtered, cached and validates coordinates", async () => {
  let calls = 0;
  const provider = (async (input: string | URL | Request, init?: RequestInit) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.searchParams.get("countrycodes"), "ng");
    assert.equal(url.searchParams.get("limit"), "5");
    assert.ok((init?.headers as Record<string, string>)["user-agent"]);
    return Response.json({ features: [
      { properties: { display_name: "Jabi, Abuja, Nigeria" }, geometry: { type: "Point", coordinates: [7.421, 9.0646] } },
      { properties: { display_name: "Invalid point" }, geometry: { type: "Point", coordinates: [999, 999] } },
    ] });
  }) as typeof fetch;
  const places = await homesFindPublicPlaces("Jabi Abuja regression", provider);
  assert.deepEqual(places, [{ label: "Jabi, Abuja, Nigeria", coordinate: { latitude: 9.0646, longitude: 7.421 } }]);
  assert.deepEqual(await homesFindPublicPlaces("Jabi Abuja regression", provider), places);
  assert.equal(calls, 1);
});

test("private addresses never reach the public place provider", async () => {
  let called = false;
  await assert.rejects(homesFindPublicPlaces("24 Private Street, Abuja", (async () => { called = true; return Response.json({}); }) as typeof fetch), /not a private address/);
  assert.equal(called, false);
});

test("a supplied area with a proximity phrase can be found without re-entering the area", async () => {
  const queries: string[] = [];
  const provider = (async (input: string | URL | Request) => {
    const query = new URL(String(input)).searchParams.get("q")!;
    queries.push(query);
    return Response.json({ features: query === "Jabi, Abuja" ? [
      { properties: { display_name: "Jabi, Abuja, Nigeria" }, geometry: { type: "Point", coordinates: [7.421, 9.0646] } },
    ] : [] });
  }) as typeof fetch;
  const result = await homesFindPublicPlaces("Jabi, Abuja close to FMC", provider);
  assert.equal(result[0]?.label, "Jabi, Abuja, Nigeria");
  assert.deepEqual(queries, ["Jabi, Abuja close to FMC", "Jabi, Abuja"]);
  let called = false;
  await assert.rejects(homesFindPublicPlaces("Private Close near FMC", (async () => { called = true; return Response.json({ features: [] }); }) as typeof fetch), /not a private address/);
  assert.equal(called, false);
});

test("place lookup requires a participant session before contacting any provider", async () => {
  let replied = false;
  await assert.rejects(homesMobileMapsDetailsHandler({
    method: "GET", pathname: "/api/homes/maps-details/places", url: new URL("http://localhost/api/homes/maps-details/places?q=Jabi"),
    requireSession: async () => { throw new Error("unauthenticated"); },
    sendJson: () => { replied = true; },
  } as never), /unauthenticated/);
  assert.equal(replied, false);
});
