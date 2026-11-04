import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { openDatabase, testPostgresDatabaseUrl } from "../src/shared/db";
import { homesWorkplace, homesWorkplaceComparisons, saveHomesWorkplace, straightLineKilometres } from "../src/homes/homes-workplaces";
import { distanceMoverFixture } from "./homes-distance-mover-fixture";

test("private workplace saves, survives another connection, retries exactly, rejects stale changes and deletes coordinates", async () => {
  const schema = `homes_workplace_${randomUUID().replaceAll("-", "")}`;
  const first = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  const f = await distanceMoverFixture(first);
  try {
    const input = { ...f.seeker, expectedVersion: 0, sourceEventId: "create", workplace: { label: "My workplace near FMC", source: "manual" as const, point: { latitude: 9.068, longitude: 7.42 } } };
    const saved = await saveHomesWorkplace(f.db, input);
    assert.equal(saved.version, 1);
    assert.equal((await saveHomesWorkplace(f.db, input)).version, 1);
    const second = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    try { assert.deepEqual(await homesWorkplace(second, f.seeker), saved); } finally { await second.close(); }
    assert.equal((await homesWorkplace(f.db, f.mover)).label, null);
    await assert.rejects(saveHomesWorkplace(f.db, { ...input, workplace: { ...input.workplace, label: "Changed replay" } }), /different change/);
    await assert.rejects(saveHomesWorkplace(f.db, { ...input, sourceEventId: "stale" }), /changed/);
    await assert.rejects(homesWorkplace(f.db, { tenantId: "wrong-tenant", participantId: f.seeker.participantId }), /verified/);
    const deleted = await saveHomesWorkplace(f.db, { ...f.seeker, expectedVersion: 1, sourceEventId: "delete", workplace: null });
    assert.equal(deleted.point, null);
    assert.equal(deleted.label, null);
    const stored = await f.db.queryOne("SELECT label,latitude,longitude FROM homes_workplaces WHERE participant_id=$1", [f.seeker.participantId]);
    assert.deepEqual(stored, { label: null, latitude: null, longitude: null });
    const receipts = await f.db.query("SELECT * FROM homes_workplace_changes WHERE participant_id=$1", [f.seeker.participantId]);
    assert.doesNotMatch(JSON.stringify(receipts), /My workplace|9\.068|7\.42/);
  } finally { await f.db.close(); }
});

test("comparison uses approximate public location before consent and exact property only after both current consents", async () => {
  const f = await distanceMoverFixture();
  try {
    await saveHomesWorkplace(f.db, { ...f.seeker, expectedVersion: 0, sourceEventId: "work", workplace: { label: "Asokoro office", source: "place_search", point: { latitude: 9.041, longitude: 7.519 } } });
    let comparison = (await homesWorkplaceComparisons(f.db, { ...f.seeker, matchId: f.matchId }))[0]!;
    assert.equal(comparison.workplaceLabel, "Asokoro office");
    assert.equal(comparison.approximate, true);
    assert.equal(comparison.distanceBasis, "public_area");
    assert.equal(comparison.measurement, "straight_line");
    const publicReference = `Apartment ${f.listingId.slice(0, 8).toUpperCase()}`;
    assert.equal(comparison.publicApartmentLabel, publicReference);
    await f.db.execute("UPDATE homes_listings SET apartment_type='1 bedroom flat, 12 Secret Street, Jabi' WHERE id=$1", [f.listingId]);
    assert.equal((await homesWorkplaceComparisons(f.db, { ...f.seeker, matchId: f.matchId }))[0]!.publicApartmentLabel, publicReference);
    for (const area of ["12 Secret Street, Jabi, Abuja", "Flat 2, Secret Close, Jabi, Abuja", "Flat B, Secret Close, Jabi, Abuja", "Apartment at ten Secret Street, Jabi, Abuja"]) {
      await f.db.execute("UPDATE homes_listings SET area_label=$1 WHERE id=$2", [area, f.listingId]);
      const hidden = (await homesWorkplaceComparisons(f.db, { ...f.seeker, matchId: f.matchId }))[0]!;
      assert.equal(hidden.publicApartmentLabel, publicReference);
      assert.doesNotMatch(JSON.stringify(hidden), /Secret Street|Secret Close|Flat 2/);
      assert.equal(hidden.distanceBasis, "public_area");
    }
    await f.db.execute("UPDATE homes_listings SET area_label='Jabi near FMC, Abuja' WHERE id=$1", [f.listingId]);
    assert.ok(comparison.distanceKm! > 8 && comparison.distanceKm! < 15);
    assert.equal("durationMinutes" in comparison, false);
    assert.equal("latitude" in comparison, false);
    await f.introduce();
    comparison = (await homesWorkplaceComparisons(f.db, { ...f.seeker, matchId: f.matchId }))[0]!;
    assert.equal(comparison.distanceBasis, "public_area");
    await f.db.execute("INSERT INTO homes_mobile_privacy_settings (tenant_id,participant_id,exact_location_visible,updated_at) VALUES ($1,$2,TRUE,$3)", [f.tenantId, f.mover.participantId, new Date().toISOString()]);
    comparison = (await homesWorkplaceComparisons(f.db, { ...f.seeker, matchId: f.matchId }))[0]!;
    assert.equal(comparison.distanceBasis, "property");
    assert.equal(comparison.approximate, false);
    await f.db.execute("UPDATE homes_introduction_consents SET status='declined' WHERE match_id=$1 AND party='lister'", [f.matchId]);
    assert.equal((await homesWorkplaceComparisons(f.db, { ...f.seeker }))[0]!.distanceBasis, "public_area");
    await f.db.execute("UPDATE homes_listings SET status='withdrawn' WHERE id=$1", [f.listingId]);
    assert.deepEqual(await homesWorkplaceComparisons(f.db, f.seeker), []);
  } finally { await f.db.close(); }
});

test("Jabi near FMC, Gwarinpa and Asokoro have meaningfully different straight-line comparisons without invented travel times", () => {
  const jabiNearFmc = { latitude: 9.0676, longitude: 7.4210 };
  const gwarinpa = { latitude: 9.112, longitude: 7.403 };
  const asokoro = { latitude: 9.041, longitude: 7.519 };
  const near = straightLineKilometres(jabiNearFmc, { latitude: 9.068, longitude: 7.42 });
  const northwest = straightLineKilometres(jabiNearFmc, gwarinpa);
  const southeast = straightLineKilometres(jabiNearFmc, asokoro);
  assert.ok(near < 0.2);
  assert.ok(northwest > 4 && northwest < 7);
  assert.ok(southeast > 9 && southeast < 13);
  assert.ok(southeast > northwest + 3);
  assert.equal(straightLineKilometres(jabiNearFmc, jabiNearFmc), 0);
  assert.throws(() => straightLineKilometres({ latitude: NaN, longitude: 0 }, jabiNearFmc), /valid location/);
});

test("distance sorting keeps public-area ties stable and distinguishes different Abuja areas", async () => {
  const f = await distanceMoverFixture();
  try {
    const gwarinpa = await distanceMoverFixture(f.db);
    const asokoro = await distanceMoverFixture(f.db);
    const kuje = await distanceMoverFixture(f.db);
    for (const [other, latitude, longitude, area] of [[gwarinpa,9.112,7.403,"Gwarinpa, Abuja"],[asokoro,9.041,7.519,"Asokoro, Abuja"],[kuje,8.88,7.22,"Kuje, Abuja"]] as const) {
      await f.db.execute("UPDATE homes_listings SET latitude=$1,longitude=$2,area_label=$3 WHERE id=$4", [latitude,longitude,area,other.listingId]);
      await f.db.execute("UPDATE homes_matches SET subscription_id=$1,seeker_participant_id=$2 WHERE id=$3", [f.searchId,f.seeker.participantId,other.matchId]);
    }
    await saveHomesWorkplace(f.db, { ...f.seeker, expectedVersion: 0, sourceEventId: "destination", workplace: { label: "Office near FMC Jabi", source: "manual", point: {latitude:9.0676,longitude:7.421} } });
    const sorted = await homesWorkplaceComparisons(f.db, { ...f.seeker, sort: "distance" });
    assert.equal(sorted.length,4);
    // Jabi and Gwarinpa share the canonical coarse public cell before disclosure.
    const tied = [f,gwarinpa].sort((a,b)=>a.matchId.localeCompare(b.matchId));
    assert.deepEqual(sorted.map((row)=>row.listingId),[...tied.map((row)=>row.listingId),asokoro.listingId,kuje.listingId]);
    assert.ok(sorted.every((row)=>row.workplaceLabel==="Office near FMC Jabi" && row.approximate && row.distanceBasis==="public_area"));
    assert.equal(sorted[0]!.distanceKm,sorted[1]!.distanceKm);
    assert.ok(sorted[1]!.distanceKm!<sorted[2]!.distanceKm! && sorted[2]!.distanceKm!+10<sorted[3]!.distanceKm!);
  } finally { await f.db.close(); }
});
