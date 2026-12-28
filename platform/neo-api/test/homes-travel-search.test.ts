/**
 * Refreshing a home search with a travel-time limit, through the real server.
 * The route service is a stub on this machine. No request leaves it.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before, beforeEach } from "node:test";
import { inspect } from "node:util";

import { processHomesConversation } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { createAppServer } from "../src/entry/dev-server";
import { evaluateHomesListingMatches, homesRepairCutOffAlerts, recordHomesTravelEvidence } from "../src/homes/homes-matching";
import { createHomesMobileSession } from "../src/homes/homes-mobile-auth";
import { refreshHomesSearchMatches } from "../src/homes/homes-search-refresh";
import { createOsrmRoutingAdapter } from "../src/homes/mobile-maps-details/providers/routing";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const TENANT = "neo-homes";
const WORK = { latitude: 9.1234, longitude: 7.4567 };
const LIMIT_MINUTES = 30;
const MESSAGE = { checking: /still checking travel times/i, unknown: /travel estimates are unavailable/i };
const LONG_AGO = "2026-08-03T10:00:00.000Z";

type Pin = { latitude: number; longitude: number };
type Home = Pin & { id: string; rent?: number; type?: string; status?: string; owner?: string };
type Reply = (res: ServerResponse, ask: { index: number; origin: Pin; homes: Pin[]; table: boolean }) => unknown;

let db: AppDatabase;
let app: Server;
let stub: Server;
let base = "";
let asked: { homes: Pin[]; table: boolean; url: string }[] = [];
let reply: Reply;
let printed = "";
let people = 0;
/** Questions and database calls of the server: how many are open now, and how many there were. */
const work = { open: 0, seen: 0 };
const originals = { error: console.error, log: console.log, warn: console.warn };

const metres = (from: Pin, to: Pin) => Math.hypot(from.latitude - to.latitude, from.longitude - to.longitude) * 155_400;
const seconds = (distance: number) => distance / 8;
const minutes = (home: Pin) => Math.max(1, Math.ceil(seconds(metres(WORK, home)) / 60));
const send = (res: ServerResponse, value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(typeof value === "string" ? value : JSON.stringify(value)); };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waypoint = (pin: Pin) => ({ location: [pin.longitude, pin.latitude], distance: 0, name: "" });
const table = (origin: Pin, homes: Pin[]) => {
  const distances = homes.map((home) => metres(origin, home) as number | null);
  return { code: "Ok", durations: [distances.map((value) => value === null ? null : seconds(value)) as (number | null)[]], distances: [distances], sources: [waypoint(origin)], destinations: homes.map(waypoint) };
};
const answer: Reply = (res, { origin, homes, table: many }) => {
  if (many) return send(res, table(origin, homes));
  const distance = metres(origin, homes[0]!);
  send(res, { code: "Ok", routes: [{ distance, duration: seconds(distance) }] });
};

const channel = (domain: string, tenantId: string, displayPhoneNumber: string) => ({ routeId: `${domain}-primary`, businessAccountId: `waba-${domain}`, phoneNumberId: `phone-${domain}`, displayPhoneNumber, tenantId, domain, environment: "test",
  eventContractVersion: `neo-${domain}-provider-events-v1`, turnContractVersion: `neo-${domain}-whatsapp-turn-v1`, credentialProfileId: `${domain}-meta-primary`, credentialVersion: `${domain}-meta-1`, featureProfileId: `${domain}-whatsapp-primary`,
  templateProfileId: `${domain}-templates-primary`, flowProfileId: `${domain}-flows-primary`, evidenceProfileId: `${domain}-release-primary`, enabled: true });

before(async () => {
  for (const name of ["error", "log", "warn"] as const) console[name] = (...parts: unknown[]) => { printed += `${parts.map((part) => inspect(part, { depth: 8 })).join(" ")}\n`; };
  stub = createServer((req: IncomingMessage, res: ServerResponse) => {
    const [, service, points] = /\/(route|table)\/v1\/driving\/([^?]+)/.exec(req.url ?? "") ?? [];
    const pins = (points ?? "").split(";").map((pair) => pair.split(",").map(Number)).map(([longitude, latitude]) => ({ latitude: latitude!, longitude: longitude! }));
    const [origin, ...homes] = pins;
    asked.push({ homes, table: service === "table", url: req.url ?? "" });
    work.open += 1; work.seen += 1;
    res.once("close", () => { work.open -= 1; });
    void reply(res, { index: asked.length, origin: origin!, homes, table: service === "table" });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  process.env.HOMES_MAPS_OSRM_DRIVING_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/routed-car`;
  db = openTestDatabase();
  await runMigrations(db);
  await db.execute("INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, created_at, updated_at) VALUES ('lister', $1, '+2348000000001', 'whatsapp', $2, $2)", [TENANT, LONG_AGO]);
  app = createAppServer({ db: watched(db), env: readEnv({
    APP_ENV: "test", APP_URL: "http://127.0.0.1", PROCESS_ROLE: "web", DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL, AUTH_SESSION_SECRET: "travel-search-test-session-secret-0001",
    MOCK_WHATSAPP_PROVIDER: "true", MOCK_AI_PROVIDER: "true", MOCK_PAYMENT_PROVIDER: "true", MOCK_IDENTITY_PROVIDER: "true", MOCK_LOGISTICS_PROVIDER: "true",
    HOMES_ENABLED: "true", HOMES_SUPPLY_ENABLED: "true", HOMES_DEMAND_ENABLED: "true", HOMES_MATCHING_ENABLED: "true",
    HOMES_CLOSED_BETA_ENABLED: "true", HOMES_OPEN_BETA_ENABLED: "true", WHATSAPP_NUMBER_ROUTES: JSON.stringify([channel("commerce", "neo", "+2348012345678"), channel("homes", TENANT, "+2348098765432")]),
  }) });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

after(async () => {
  Object.assign(console, originals);
  stub?.closeAllConnections();
  await new Promise<void>((resolve) => stub ? stub.close(() => resolve()) : resolve());
  app?.closeAllConnections();
  await new Promise<void>((resolve) => app ? app.close(() => resolve()) : resolve());
  await db?.close();
});

beforeEach(() => { reply = answer; asked = []; printed = ""; delete process.env.HOMES_MAPS_ROUTE_FRESHNESS_SECONDS; ownServerTable(false); });

/** The same database, with its calls counted in `work`. */
function watched(database: AppDatabase): AppDatabase {
  return new Proxy(database, { get: (target, name) => {
    const value = Reflect.get(target, name) as unknown;
    if (typeof value !== "function") return value;
    if (!["query", "queryOne", "execute", "transaction", "withAdvisoryLock", "tryWithAdvisoryLock"].includes(String(name))) return value.bind(target) as unknown;
    return async (...input: unknown[]) => {
      work.open += 1; work.seen += 1;
      try { return await (value as (...all: unknown[]) => unknown).apply(target, input); } finally { work.open -= 1; }
    };
  } });
}

/** The provider set and the route answers are kept per process. A test starts without either. */
function ownServerTable(enabled: boolean): void {
  if (enabled) process.env.HOMES_MAPS_OSRM_TABLE_ENABLED = "true"; else delete process.env.HOMES_MAPS_OSRM_TABLE_ENABLED;
  const kept = globalThis as unknown as Record<symbol, unknown>;
  delete kept[Symbol.for("neo.homes.maps.providers")];
  delete kept[Symbol.for("neo.homes.maps.provider-cache")];
}

/** How long the route service's answers may be used. The default is 15 minutes. */
function freshFor(seconds: number): void {
  ownServerTable(false);
  process.env.HOMES_MAPS_ROUTE_FRESHNESS_SECONDS = String(seconds);
}

/** Lets the travel times of a search expire now. Short lives would depend on the speed of the computer, because a run stops at two thirds of them. */
async function expireTimes(searchId: string): Promise<void> {
  await db.execute("UPDATE homes_travel_evidence SET fresh_until = observed_at WHERE subscription_id = $1", [searchId]);
  ownServerTable(false);
}

/** Makes the database slow or broken where a row is added to a table. */
async function trigger(tableName: string, body: string): Promise<void> {
  await db.execute(`CREATE FUNCTION travel_test_${tableName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$`);
  await db.execute(`CREATE TRIGGER travel_test BEFORE INSERT ON ${tableName} FOR EACH ROW EXECUTE FUNCTION travel_test_${tableName}()`);
}
const noTrigger = async (tableName: string) => await db.execute(`DROP FUNCTION travel_test_${tableName}() CASCADE`);

/** Homes that fit, a little further away each time. All are inside the time limit. */
const fitting = (count: number, prefix = "fit"): Home[] => Array.from({ length: count }, (_, index) => ({ id: `${prefix}-${String(index).padStart(3, "0")}`, latitude: WORK.latitude + 0.001 + index * 0.0004, longitude: WORK.longitude - 0.002 }));

async function market(homes: Home[]): Promise<Home[]> {
  await db.execute("UPDATE homes_listings SET status = 'withdrawn' WHERE status = 'published'");
  return await publish(homes);
}

async function publish(homes: Home[]): Promise<Home[]> {
  for (const home of homes) {
    home.id = `${people}-${home.id}`;
    await db.execute(`INSERT INTO homes_listings (id, tenant_id, owner_participant_id, conversation_identity, source_route_id, source_event_id, status, apartment_type, rent_minor_units, currency, rent_period, fees_confirmed, availability_date,
      latitude, longitude, location_source, location_provenance_event_id, area_label, version, expires_at, published_at, created_at, updated_at, rent_periods_due_upfront)
      VALUES ($1, $2, $3, 'whatsapp:lister', 'homes-primary', $1, $4, $5, $6, 'NGN', 'annual', TRUE, '2026-09-01', $7, $8, 'whatsapp_pinned_location', $1, 'Gwarinpa', 1, '2099-01-01T00:00:00.000Z', $9, $9, $9, 1)`,
    [home.id, TENANT, home.owner ?? "lister", home.status ?? "published", home.type ?? "2 bedroom flat", home.rent ?? 150_000_000, home.latitude, home.longitude, LONG_AGO]);
  }
  return homes;
}

type Seeker = { participantId: string; token: string; searchId: string };

async function seeker(travel: { minutes: number | null } = { minutes: LIMIT_MINUTES }): Promise<Seeker> {
  people += 1;
  const participantId = `seeker-${people}`;
  const phone = `+23480100${String(people).padStart(5, "0")}`;
  await db.execute("INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, created_at, updated_at) VALUES ($1, $2, $3, 'whatsapp', $4, $4)", [participantId, TENANT, phone, LONG_AGO]);
  const searchId = await addSearch(participantId, "a", travel.minutes);
  return { participantId, searchId, token: (await createHomesMobileSession(db, { tenantId: TENANT, participantId, canonicalPhone: phone, platform: "native" })).token };
}

async function addSearch(participantId: string, name: string, limit: number | null): Promise<string> {
  const id = `${participantId}-${name}`;
  await db.execute(`INSERT INTO homes_search_subscriptions (id, tenant_id, participant_id, conversation_identity, source_route_id, source_event_id, status, apartment_type, area_label, max_rent_minor_units, currency, max_rent_period, fee_treatment,
      move_in_start, move_in_end, notification_preference, notification_consent, notification_consent_at, notification_consent_event_id, version, activated_at, expires_at, created_at, updated_at, allow_incomplete_costs,
      reference_latitude, reference_longitude, reference_location_source, reference_location_event_id, desired_travel_minutes, travel_mode)
    VALUES ($1, $2, $3, 'whatsapp:' || $3, 'homes-primary', $1, 'active', '2 bedroom flat', 'Gwarinpa', 200000000, 'NGN', 'annual', 'rent_only', '2026-10-01', '2026-10-30', 'instant', TRUE, $4, 'consent', 1, $4, '2099-01-01T00:00:00.000Z', $4, $4, TRUE,
      $5, $6, 'whatsapp_pinned_location', 'pin', $7, $8)`, [id, TENANT, participantId, LONG_AGO, WORK.latitude, WORK.longitude, limit, limit === null ? null : "driving"]);
  return id;
}

async function refresh(person: Seeker): Promise<{ status: string; message?: string; body: string }> {
  const response = await fetch(`${base}/api/homes/search-agent/matches/refresh`, { method: "POST", headers: { authorization: `Bearer ${person.token}`, "content-type": "application/json" }, body: "{}" });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  return { ...(JSON.parse(body) as { matching: { status: string; message?: string } }).matching, body };
}

const matched = async (searchId: string) => (await db.query<{ listing_id: string }>("SELECT listing_id FROM homes_matches WHERE subscription_id = $1 ORDER BY listing_id", [searchId])).map((row) => row.listing_id);
const evidence = async (searchId: string) => await db.query<Record<string, unknown>>("SELECT listing_id, evidence_type, provider, travel_mode, duration_minutes, provider_reference_hash FROM homes_travel_evidence WHERE subscription_id = $1 ORDER BY listing_id, observed_at", [searchId]);
const measured = async (searchId: string) => [...new Set((await evidence(searchId)).map((row) => String(row.listing_id)))];
/** What the one-home-at-a-time code has always written for a home. */
const expectedEvidence = (homes: Home[]) => homes.map((home) => ({ listing_id: home.id, evidence_type: "provider_route_time", provider: "osrm", travel_mode: "driving", duration_minutes: minutes(home),
  provider_reference_hash: createHash("sha256").update(`osrm:driving:${Math.round(metres(WORK, home))}:${minutes(home)}`).digest("hex") }));
const ids = (homes: Home[]) => homes.map((home) => home.id).sort();
const askedPins = () => asked.flatMap((request) => request.homes).map((pin) => `${pin.latitude.toFixed(6)},${pin.longitude.toFixed(6)}`).sort();
const pinsOf = (homes: Home[]) => homes.map((pin) => `${pin.latitude.toFixed(6)},${pin.longitude.toFixed(6)}`).sort();

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const end = Date.now() + 45_000;
  while (!await check()) { if (Date.now() > end) assert.fail(`Timed out waiting until ${what}.`); await pause(25); }
}
/** The alert is written just after its match, so this waits for the last one and then checks that no other follows. */
async function oneAlertEach(person: Seeker, homes: Home[]): Promise<void> {
  const alerted = async () => (await db.query<{ listing_id: string }>("SELECT m.listing_id FROM homes_match_alerts a JOIN homes_matches m ON m.id = a.match_id WHERE m.subscription_id = $1 ORDER BY 1", [person.searchId])).map((row) => row.listing_id);
  await until(async () => (await alerted()).length >= homes.length, "every match has its alert");
  await pause(500);
  assert.deepEqual(await alerted(), ids(homes), "one alert for each match, however it was found");
}
/** Waits until the server has done nothing for a while: no question and no database call is open or new, however slow the computer is. */
async function quiet(): Promise<void> {
  for (let seen = -1; work.open > 0 || seen !== work.seen;) { seen = work.seen; await pause(500); }
}

for (const size of [10, 25, 160]) {
  test(`${size} homes: only those that pass every other rule are measured, and all that fit are matched`, { timeout: 60_000 }, async () => {
    const person = await seeker();
    const fit = fitting(size / 5);
    const slow: Home = { id: "slow", latitude: WORK.latitude + 0.11, longitude: WORK.longitude };
    const misfits: Home[] = Array.from({ length: size - fit.length - 1 }, (_, index) => ({ id: `a-misfit-${index}`, latitude: WORK.latitude - 0.001 * (index + 1), longitude: WORK.longitude + 0.003,
      ...[{ rent: 900_000_000 }, { type: "Studio apartment" }, { owner: person.participantId }][index % 3] }));
    await market([...misfits, ...fit, slow]);
    const first = await refresh(person);
    assert.ok(first.status === "ready" || MESSAGE.checking.test(first.message ?? ""), first.message ?? first.status);
    await until(async () => (await measured(person.searchId)).length > fit.length, "every home that passes the other rules is measured");
    await oneAlertEach(person, fit);
    assert.deepEqual(await matched(person.searchId), ids(fit));
    assert.deepEqual(askedPins(), pinsOf([...fit, slow]), "one question for each home that passes the other rules, none for the rest");
    assert.deepEqual(await evidence(person.searchId), expectedEvidence([...fit, slow]));

    const again = await refresh(person);
    assert.equal(again.status, "ready");
    assert.equal(asked.length, fit.length + 1, "a home with a fresh travel time is not asked about again");
  });
}

test("no home that fits: the route service is not asked at all", async () => {
  const person = await seeker();
  await market(fitting(12).map((home) => ({ ...home, rent: 900_000_000 })));
  assert.equal((await refresh(person)).status, "ready");
  assert.equal(asked.length, 0);
  assert.deepEqual(await matched(person.searchId), []);
});

test("a search without a travel limit asks nothing and matches as before", async () => {
  const person = await seeker({ minutes: null });
  const homes = await market(fitting(12));
  assert.equal((await refresh(person)).status, "ready");
  assert.equal(asked.length, 0);
  assert.deepEqual(await matched(person.searchId), ids(homes));
});

test("a slow service: the person is answered while the rest is still being measured", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(8));
  reply = async (res, ask) => { await pause(400); await answer(res, ask); };
  const first = await refresh(person);
  assert.match(first.message ?? "", MESSAGE.checking);
  assert.ok(asked.length < homes.length, `answered after ${asked.length} questions`);
  await until(async () => (await matched(person.searchId)).length === homes.length, "the rest is matched after the answer");
  assert.deepEqual(await evidence(person.searchId), expectedEvidence(homes));
  await oneAlertEach(person, homes);
});

test("a silent service: the person is answered, two failures end the run, and the next refresh recovers", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(12));
  const held: ServerResponse[] = [];
  reply = (res) => { held.push(res); };
  const first = await refresh(person);
  assert.match(first.message ?? "", MESSAGE.checking);
  assert.equal(asked.length, 1);
  reply = (res) => { res.destroy(); };
  held[0]!.destroy();
  await until(() => asked.length === 2, "the second home is tried");
  await quiet();
  assert.equal(asked.length, 2, "a dead service is not asked about the other ten");
  assert.deepEqual(await matched(person.searchId), []);
  assert.deepEqual(await evidence(person.searchId), []);
  reply = answer;
  await refresh(person);
  await until(async () => (await matched(person.searchId)).length === homes.length, "all are matched once the service is back");
});

for (const [status, questions, code] of [[429, 1], [401, 1], [403, 1], [500, 2], [404, 2], [200, 2, "InvalidUrl"]] as const) {
  test(`a service that answers ${status}${code ? ` with the code ${code}` : ""}: ${questions} question(s), nothing is matched or invented, and the next refresh recovers`, { timeout: 60_000 }, async () => {
    const person = await seeker();
    const homes = await market(fitting(8));
    reply = (res) => send(res, { code: code ?? "Error" }, status);
    const first = await refresh(person);
    assert.equal(first.status, "unavailable");
    assert.match(first.message ?? "", MESSAGE.unknown);
    assert.equal(asked.length, questions);
    assert.deepEqual(await evidence(person.searchId), []);
    assert.deepEqual(await matched(person.searchId), []);
    reply = answer;
    await refresh(person);
    await until(async () => (await matched(person.searchId)).length === homes.length, "all are matched once the service is back");
  });
}

test("broken answers for some homes: those stay unknown, the others are matched", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(8));
  const broken = [
    (res: ServerResponse) => send(res, { code: "NoRoute", message: "Impossible route between points" }, 400),
    (res: ServerResponse) => send(res, "<html>busy</html>"),
    (res: ServerResponse) => send(res, { code: "Ok", routes: [{ distance: 1000, duration: null }] }),
    (res: ServerResponse) => send(res, { code: "Ok", routes: [{ distance: 1000, duration: -5 }] }),
  ];
  // Every other home gets a broken answer.
  reply = (res, ask) => ask.index % 2 ? broken[(ask.index - 1) / 2]!(res) : answer(res, ask);
  const first = await refresh(person);
  assert.match(first.message ?? "", MESSAGE.unknown);
  const known = homes.filter((_, index) => index % 2);
  assert.deepEqual(await matched(person.searchId), ids(known));
  assert.deepEqual(await evidence(person.searchId), expectedEvidence(known));
});

test("a home that is changed or withdrawn meanwhile is never matched on old facts", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(6));
  const [moving, , withdrawn, dearer, moved, last] = homes as [Home, Home, Home, Home, Home, Home];
  const change = async (home: Home, set: string, ...values: unknown[]) => await db.execute(`UPDATE homes_listings SET ${set}, version = version + 1, updated_at = $1 WHERE id = $2`, [new Date().toISOString(), home.id, ...values]);
  const oldPins = { moving: pinsOf([moving])[0]!, moved: pinsOf([moved])[0]! };
  reply = async (res, ask) => {
    if (ask.index === 1) {
      await pause(5);
      // The first home moves far away while its old pin is being measured. Three later ones change before their turn.
      moving.latitude = WORK.latitude + 0.2; moved.latitude = WORK.latitude + 0.05;
      await change(moving, "latitude = $3", moving.latitude);
      await change(withdrawn, "status = 'withdrawn'");
      await change(dearer, "rent_minor_units = $3", 900_000_000);
      await change(moved, "latitude = $3", moved.latitude);
    }
    await answer(res, ask);
  };
  await refresh(person);
  await quiet();
  assert.deepEqual(await matched(person.searchId), ids([homes[1]!, moved, last]));
  assert.ok(askedPins().includes(oldPins.moving) && !askedPins().includes(oldPins.moved), "a home that moved before its turn is measured at its new pin");
  assert.equal(asked.length, 4, "the withdrawn and the dearer home are not asked about");
  await refresh(person);
  await quiet();
  assert.deepEqual(askedPins().filter((pin) => pin === pinsOf([moving])[0]).length, 1, "the next refresh measures the new pin");
  assert.deepEqual(await matched(person.searchId), ids([homes[1]!, moved, last]), "and it is too far away");
});

test("a search that is paused meanwhile ends the measuring", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(12));
  reply = async (res, ask) => {
    if (ask.index === 3) await db.execute("UPDATE homes_search_subscriptions SET status = 'paused', version = version + 1, updated_at = $1 WHERE id = $2", [new Date().toISOString(), person.searchId]);
    await answer(res, ask);
  };
  await refresh(person);
  await quiet();
  assert.equal(asked.length, 3);
  assert.deepEqual(await matched(person.searchId), ids(homes.slice(0, 2)), "only the two that were measured and matched before the pause");
});

test("a search whose start point is moved meanwhile gets no match on times from the old point", { timeout: 60_000 }, async () => {
  const person = await seeker();
  await market(fitting(8));
  reply = async (res, ask) => {
    if (ask.index === 3) await db.execute("UPDATE homes_search_subscriptions SET reference_latitude = $1, version = version + 1, updated_at = $2 WHERE id = $3", [WORK.latitude + 0.3, new Date().toISOString(), person.searchId]);
    await answer(res, ask);
  };
  await refresh(person);
  await quiet();
  assert.equal(asked.length, 3, "the old start point is not asked about any more");
  const current = await db.query("SELECT m.id FROM homes_matches m JOIN homes_search_subscriptions s ON s.id = m.subscription_id AND s.version = m.subscription_version WHERE s.id = $1", [person.searchId]);
  assert.equal(current.length, 0, "a search that is still active is not matched on old times");
});

test("travel times that expire during a long run: every measured home is matched, the run ends in time and later refreshes reach the rest", { timeout: 90_000 }, async () => {
  freshFor(3);
  const person = await seeker();
  const homes = await market(fitting(20));
  const askedAt: number[] = [];
  reply = async (res, ask) => { askedAt.push(performance.now()); await pause(300); await answer(res, ask); };
  await refresh(person);
  await quiet();
  assert.deepEqual(await matched(person.searchId), await measured(person.searchId), "nothing that was measured is lost");
  assert.ok(asked.length < homes.length && askedAt.at(-1)! - askedAt[0]! < 2_500, "the run ends well before its first travel times expire");
  for (let round = 2; round <= 15 && (await matched(person.searchId)).length < homes.length; round += 1) { freshFor(3); await refresh(person); await quiet(); }
  assert.deepEqual(await matched(person.searchId), ids(homes), "a few refreshes reach every home");
});

test("a database error half-way: what was measured is matched, the log says no more than a code, and the next refresh goes on", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(16));
  reply = async (res, ask) => { await pause(250); await answer(res, ask); };
  const secret = `pin ${WORK.latitude},${WORK.longitude} of ${person.participantId}`;
  await trigger("homes_travel_evidence", `IF NEW.listing_id = '${homes[10]!.id}' THEN RAISE EXCEPTION '${secret}'; END IF;`);
  try {
    const first = await refresh(person);
    assert.match(first.message ?? "", MESSAGE.checking);
    await until(() => printed.includes("travel_refresh_stopped"), "the run has stopped");
  } finally { await noTrigger("homes_travel_evidence"); }
  assert.deepEqual(await matched(person.searchId), ids(homes.slice(0, 10)));
  await oneAlertEach(person, homes.slice(0, 10));
  assert.equal(printed, "'homes.search.travel_refresh_stopped'\n", "neither the error text nor a map point is in the log");
  await refresh(person);
  await until(async () => (await matched(person.searchId)).length === homes.length, "the next refresh measures the rest");
});

test("a home that was measured but not matched when the process stopped is matched by the next refresh, without a new question", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(5));
  await refresh(person);
  await oneAlertEach(person, homes);
  await db.execute("DELETE FROM homes_match_alerts WHERE match_id IN (SELECT id FROM homes_matches WHERE listing_id = ANY($1))", [[homes[1]!.id, homes[3]!.id]]);
  await db.execute("DELETE FROM homes_matches WHERE listing_id = $1", [homes[1]!.id]);
  await db.execute("DELETE FROM outbox_commands WHERE aggregate_id = $1", [person.searchId]);
  asked = [];
  assert.equal((await refresh(person)).status, "ready");
  await oneAlertEach(person, homes);
  assert.equal(asked.length, 0);
});

test("slow matching does not hold back the answer", { timeout: 60_000 }, async () => {
  ownServerTable(true);
  const person = await seeker();
  const homes = await market(fitting(50));
  await trigger("homes_matches", "PERFORM pg_sleep(0.1);");
  try {
    const started = Date.now();
    const first = await refresh(person);
    assert.ok(Date.now() - started < 3_500, `answered after ${Date.now() - started} ms`);
    assert.match(first.message ?? "", MESSAGE.checking);
    await until(async () => (await matched(person.searchId)).length === homes.length, "the rest is matched after the answer");
  } finally { await noTrigger("homes_matches"); }
});

test("a search with nothing left to measure does not say it is still checking when another search used up the time", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(5));
  await refresh(person);
  await oneAlertEach(person, homes);
  // Refreshed first, because it is newer. Its matching alone takes longer than a person waits for travel times.
  const other = await addSearch(person.participantId, "b", null);
  await db.execute("UPDATE homes_search_subscriptions SET updated_at = $1 WHERE id = $2", [new Date(Date.parse(LONG_AGO) + 60_000).toISOString(), other]);
  await trigger("homes_matches", "PERFORM pg_sleep(0.4);");
  try {
    assert.equal((await refresh(person)).status, "ready");
    assert.deepEqual(await matched(other), ids(homes));
    await db.execute("DELETE FROM homes_matches WHERE subscription_id = $1", [other]);
    await db.execute("UPDATE homes_listings SET updated_at = $1, version = 2 WHERE id = $2", [new Date().toISOString(), homes[0]!.id]);
    ownServerTable(false);
    reply = async (res, ask) => { await pause(1_000); await answer(res, ask); };
    assert.match((await refresh(person)).message ?? "", MESSAGE.checking, "one home has to be measured again");
  } finally { await noTrigger("homes_matches"); }
});

test("two homes that always fail do not block the homes after them", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(20));
  const failing = pinsOf(homes.slice(3, 5));
  reply = async (res, ask) => failing.includes(pinsOf(ask.homes as Home[])[0]!) ? send(res, { code: "Error" }, 500) : await answer(res, ask);
  const rounds: [number, number][] = [];
  for (let round = 1; round <= 5; round += 1) {
    asked = [];
    await refresh(person);
    await quiet();
    rounds.push([asked.length, (await matched(person.searchId)).length]);
  }
  assert.deepEqual(rounds, [[5, 3], [17, 18], [2, 18], [2, 18], [2, 18]], "questions and matches");
  reply = answer;
  await refresh(person);
  await until(async () => (await matched(person.searchId)).length === homes.length, "they match once the service knows them");
});

test("homes without a road are asked about again only after the homes that were not tried yet", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(4));
  const noRoad = pinsOf(homes.slice(0, 3));
  reply = async (res, ask) => noRoad.includes(pinsOf(ask.homes as Home[])[0]!) ? send(res, { code: "NoRoute" }, 400) : await answer(res, ask);
  await refresh(person);
  await quiet();
  assert.equal(asked.length, 4, "a home without a road does not end the run");
  const [late] = await publish([{ ...fitting(6)[5]!, id: "z-late" }]);
  asked = [];
  await refresh(person);
  await quiet();
  assert.deepEqual(asked.flatMap((request) => pinsOf(request.homes as Home[])), [...pinsOf([late!]), ...noRoad]);
});

test("a long run stops after two thirds of the life of its first travel time, not before", { timeout: 60_000 }, async () => {
  freshFor(60);
  const person = await seeker();
  await market(fitting(8));
  const real = performance.now.bind(performance);
  reply = async (res, ask) => {
    if (ask.index === 2) performance.now = () => real() + 20_000;
    if (ask.index === 5) performance.now = () => real() + 40_000;
    await answer(res, ask);
  };
  try { await measureDirectly(person); } finally { performance.now = real; }
  assert.equal(asked.length, 5);
});

test("the time limit of a run also holds when the service never gives a travel time", { timeout: 60_000 }, async () => {
  const person = await seeker();
  await market(fitting(8));
  const real = performance.now.bind(performance);
  reply = (res, ask) => { if (ask.index === 3) performance.now = () => real() + 601_000; send(res, { code: "NoRoute" }, 400); };
  try {
    await refresh(person);
    await quiet();
  } finally { performance.now = real; }
  assert.equal(asked.length, 3);
});

/** Measures and matches like the server, and tells which homes it matched. */
async function measureDirectly(person: Seeker, waitMs = 20_000): Promise<{ status: string; message?: string; done: string[] }> {
  const done: string[] = [];
  const event = `direct-${asked.length}-${Date.now()}`;
  const result = await refreshHomesSearchMatches({
    db, search: { id: person.searchId, tenantId: TENANT, participantId: person.participantId, version: 1, desiredTravelMinutes: LIMIT_MINUTES }, answerBy: Date.now() + waitMs,
    routing: createOsrmRoutingAdapter({ baseUrlByMode: { driving: process.env.HOMES_MAPS_OSRM_DRIVING_URL! }, userAgent: "test", freshnessSeconds: Number(process.env.HOMES_MAPS_ROUTE_FRESHNESS_SECONDS ?? 900) }),
    matchAll: async () => assert.fail("a search with a travel limit is matched home by home"),
    matchHome: async (listingId) => {
      done.push(listingId);
      await evaluateHomesListingMatches(db, { tenantId: TENANT, listingId, subscriptionId: person.searchId, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: event, traceId: event });
    },
  });
  return { ...result, done };
}
const alertsOf = async (person: Seeker) => await db.query<{ id: string; listing_id: string; outbox_command_id: string | null }>("SELECT a.id, m.listing_id, a.outbox_command_id FROM homes_match_alerts a JOIN homes_matches m ON m.id = a.match_id WHERE a.recipient_participant_id = $1 ORDER BY m.listing_id", [person.participantId]);
const queuedFor = async (person: Seeker) => (await db.query<{ id: string }>("SELECT id FROM outbox_commands WHERE aggregate_id LIKE $1 ORDER BY id", [`${person.participantId}-%`])).map((row) => row.id);

test("a home that is matched and alerted is not measured again; one whose alert still waits is, after all homes without a match", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const [tooFar, ...homes] = await market([{ id: "too-far", latitude: WORK.latitude + 0.11, longitude: WORK.longitude }, ...fitting(4)]);
  assert.equal((await measureDirectly(person)).status, "ready");
  const [, waiting] = await alertsOf(person);
  await db.execute("UPDATE homes_match_alerts SET status = 'delivered' WHERE recipient_participant_id = $1 AND id <> $2", [person.participantId, waiting!.id]);
  const [late] = await publish([{ ...fitting(6)[5]!, id: "z-late" }]);
  await expireTimes(person.searchId);
  asked = [];
  // The waiting alert needs a fresh time to be sent. That is no reason to say that more matches may appear.
  let answered!: () => void;
  const held = new Promise<void>((resolve) => { answered = resolve; });
  reply = async (res, ask) => { if (ask.index === 3) await held; await answer(res, ask); };
  const again = await measureDirectly(person, 5_000);
  answered();
  assert.equal(again.status, "ready", again.message ?? "");
  await quiet();
  assert.deepEqual(asked.flatMap((request) => pinsOf(request.homes as Home[])), [late!, tooFar!, homes[1]!].flatMap((home) => pinsOf([home])));
  assert.deepEqual(await matched(person.searchId), ids([...homes, late!]));
});

/** The amounts of rent in the WhatsApp reply to "show me homes". */
async function shownOnWhatsApp(person: Seeker): Promise<string[]> {
  const phone = (await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE id = $1", [person.participantId]))!.canonical_phone;
  const id = randomUUID();
  const reply = await processHomesConversation(db, { tenantId: TENANT, conversationIdentity: `homes-primary:${phone}`, routeId: "homes-primary", sourceEventId: id, traceId: id,
    event: { eventId: id, providerMessageId: id, fromPhoneNumber: phone, messageType: "text", body: "show me homes", rawPayload: {} }, provider: mockWhatsAppProvider });
  assert.equal(reply.outcome, "homes_search_results");
  const rents = [...(reply.message.body ?? "").matchAll(/Rent: ₦([\d,]+)/g)].map((match) => match[1]!);
  assert.equal(/could not find a suitable/i.test(reply.message.body ?? ""), rents.length === 0);
  return rents.sort();
}

test("show me homes on WhatsApp lists the matches of the search after their travel times have expired", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market([...fitting(3).map((home, index) => ({ ...home, rent: 101_000_000 + index * 1_000_000 })), { id: "too-far", latitude: WORK.latitude + 0.11, longitude: WORK.longitude, rent: 109_000_000 }]);
  await measureDirectly(person);
  const all = ["1,010,000", "1,020,000", "1,030,000"];
  assert.deepEqual(await shownOnWhatsApp(person), all);
  await expireTimes(person.searchId);
  asked = [];
  assert.deepEqual(await shownOnWhatsApp(person), all, "a match stays a match");
  assert.equal(asked.length, 0, "nothing is measured for the reply");
  assert.deepEqual(await shownOnWhatsApp({ ...person, participantId: (await seeker()).participantId }), [], "another person has no match with these homes");
  await db.execute("UPDATE homes_matches SET status = 'declined' WHERE listing_id = $1", [homes[0]!.id]);
  assert.deepEqual(await shownOnWhatsApp(person), all.slice(1), "a declined match does not count");
  await db.execute("UPDATE homes_listings SET version = version + 1, updated_at = $1 WHERE id = $2", [new Date().toISOString(), homes[1]!.id]);
  assert.deepEqual(await shownOnWhatsApp(person), all.slice(2), "nor does the match with an older version of the home");
  await db.execute("UPDATE homes_search_subscriptions SET version = version + 1, updated_at = $1 WHERE id = $2", [new Date().toISOString(), person.searchId]);
  assert.deepEqual(await shownOnWhatsApp(person), [], "nor with an older version of the search");
  await recordHomesTravelEvidence(db, { tenantId: TENANT, listingId: homes[0]!.id, subscriptionId: person.searchId, provider: "osrm", travelMode: "driving", durationMinutes: 5, observedAt: new Date().toISOString(), freshUntil: "2099-01-01T00:00:00.000Z", providerReference: "test" });
  assert.deepEqual(await shownOnWhatsApp(person), all.slice(0, 1), "a home with a fresh travel time needs no match, as before");
});

test("matches that will never get an alert are not worked through again at every refresh", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(4));
  await db.execute("INSERT INTO homes_mobile_notification_preferences (tenant_id, participant_id, kind, enabled, updated_at) VALUES ($1, $2, 'match_alert', FALSE, $3)", [TENANT, person.participantId, LONG_AGO]);
  assert.deepEqual((await measureDirectly(person)).done, ids(homes));
  assert.deepEqual((await measureDirectly(person)).done, [], "alerts are off");
  await db.execute("UPDATE homes_mobile_notification_preferences SET enabled = TRUE WHERE participant_id = $1", [person.participantId]);
  assert.deepEqual((await measureDirectly(person)).done, ids(homes), "alerts are on again");
  await oneAlertEach(person, homes);
  const other = { ...person, searchId: await addSearch(person.participantId, "b", LIMIT_MINUTES) };
  assert.deepEqual((await measureDirectly(other)).done, ids(homes));
  assert.deepEqual((await measureDirectly(other)).done, [], "the person's first search has sent the alerts");
  assert.equal((await alertsOf(person)).length, homes.length);
});

test("an alert that was cut off half-way is sent once after the next refresh", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(3));
  await measureDirectly(person);
  const [noMessage, notLinked, whole] = await alertsOf(person);
  await db.execute("UPDATE homes_match_alerts SET outbox_command_id = NULL WHERE id = ANY($1)", [[noMessage!.id, notLinked!.id]]);
  await db.execute("DELETE FROM outbox_commands WHERE id = $1", [noMessage!.outbox_command_id]);
  assert.equal((await refresh(person)).status, "ready");
  const after = await alertsOf(person);
  assert.deepEqual(after.map((alert) => alert.listing_id), ids(homes), "one alert for each home");
  assert.deepEqual(after.map((alert) => alert.outbox_command_id).sort(), await queuedFor(person), "each alert has its own message and there is no other");
  assert.deepEqual(after.slice(1), [{ ...notLinked!, outbox_command_id: notLinked!.outbox_command_id }, whole], "a message that was already queued is kept, not written again");
  for (const { id, outbox_command_id } of after) {
    const message = await db.queryOne<{ canonical_payload_json: string }>("SELECT canonical_payload_json FROM outbox_commands WHERE id = $1", [outbox_command_id]);
    assert.equal((JSON.parse(message!.canonical_payload_json) as { alertId: string }).alertId, id);
  }
});

test("a stop while a match, its alert or its message is written leaves nothing half done, so other work can still alert", { timeout: 60_000 }, async () => {
  for (const [tableName, when] of [["homes_match_alerts", "before the alert"], ["outbox_commands", "between the alert and its message"], ["homes_connection_events", "after the message"]] as const) {
    const person = await seeker();
    const [home] = await market(fitting(1));
    await trigger(tableName, "RAISE EXCEPTION 'stopped';");
    try { await assert.rejects(measureDirectly(person), when); } finally { await noTrigger(tableName); }
    assert.deepEqual([await matched(person.searchId), await alertsOf(person), await queuedFor(person)], [[], [], []], when);
    // Publishing the home again does this. It repairs nothing, and an alert without its message would stop it.
    await evaluateHomesListingMatches(db, { tenantId: TENANT, listingId: home!.id, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: `again-${home!.id}`, traceId: "again" });
    const alerts = await alertsOf(person);
    assert.equal(alerts.length, 1, when);
    assert.deepEqual(alerts.map((alert) => alert.outbox_command_id), await queuedFor(person), when);
  }
});

test("two searches of one person that find the same home at the same time give one alert", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const second = await addSearch(person.participantId, "b", LIMIT_MINUTES);
  await market(fitting(1));
  await trigger("outbox_commands", "PERFORM pg_sleep(0.5);");
  try { await Promise.all([measureDirectly(person), measureDirectly({ ...person, searchId: second })]); } finally { await noTrigger("outbox_commands"); }
  assert.equal((await matched(person.searchId)).length + (await matched(second)).length, 2);
  assert.equal((await alertsOf(person)).length, 1);
  assert.equal((await queuedFor(person)).length, 1);
});

test("an alert that is being written at this moment is not taken for a cut-off one", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const [home] = await market(fitting(1));
  await recordHomesTravelEvidence(db, { tenantId: TENANT, listingId: home!.id, subscriptionId: person.searchId, provider: "osrm", travelMode: "driving", durationMinutes: 5, observedAt: new Date().toISOString(), freshUntil: "2099-01-01T00:00:00.000Z", providerReference: "test" });
  await trigger("outbox_commands", "PERFORM pg_sleep(0.8);");
  try {
    const writing = evaluateHomesListingMatches(db, { tenantId: TENANT, listingId: home!.id, subscriptionId: person.searchId, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: "writing", traceId: "writing" });
    await pause(400);
    await homesRepairCutOffAlerts(db, { tenantId: TENANT, subscriptionId: person.searchId, now: new Date().toISOString() });
    await writing;
  } finally { await noTrigger("outbox_commands"); }
  assert.deepEqual((await alertsOf(person)).map((alert) => alert.outbox_command_id), await queuedFor(person));
  assert.equal((await alertsOf(person)).length, 1);
});

test("homes that were measured but not matched yet count as open", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(5));
  await refresh(person);
  await oneAlertEach(person, homes);
  await db.execute("DELETE FROM homes_match_alerts WHERE recipient_participant_id = $1", [person.participantId]);
  await db.execute("DELETE FROM homes_matches WHERE subscription_id = $1", [person.searchId]);
  await trigger("homes_matches", "PERFORM pg_sleep(0.5);");
  try {
    assert.match((await refresh(person)).message ?? "", MESSAGE.checking);
    await until(async () => (await matched(person.searchId)).length === homes.length, "the rest is matched after the answer");
  } finally { await noTrigger("homes_matches"); }
});

test("a search that is edited while it is measured gets a run of its own", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(6));
  reply = async (res, ask) => { await pause(800); await answer(res, ask); };
  const before = refresh(person);
  await until(() => asked.length > 0, "the first home is asked about");
  await db.execute("UPDATE homes_search_subscriptions SET desired_travel_minutes = 29, version = version + 1, updated_at = $1 WHERE id = $2", [new Date().toISOString(), person.searchId]);
  reply = answer;
  assert.notEqual((await refresh(person)).status, "error");
  await until(async () => (await matched(person.searchId)).length === homes.length, "all are matched for the edited search");
  await before;
});

test("a home that has expired is not asked about", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(3));
  await db.execute("UPDATE homes_listings SET expires_at = $1 WHERE id = $2", [LONG_AGO, homes[1]!.id]);
  await refresh(person);
  await until(async () => (await matched(person.searchId)).length === 2, "the two others are matched");
  assert.deepEqual(askedPins(), pinsOf([homes[0]!, homes[2]!]));
});

test("a refresh that joins a running one does not say ready before it has seen a home that was published meanwhile", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(2));
  reply = async (res, ask) => { await pause(250); await answer(res, ask); };
  const first = refresh(person);
  await until(() => asked.length > 0, "the first home is asked about");
  const [late] = await publish([{ ...fitting(6)[5]!, id: "z-late" }]);
  const second = await refresh(person);
  if (second.status === "ready") assert.deepEqual(await matched(person.searchId), ids([...homes, late!]));
  else assert.match(second.message ?? "", MESSAGE.checking, "on a slow computer");
  await first;
});

test("a refresh that joins a run which only measures matched homes again does not say ready before it looked for new homes", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(2));
  assert.equal((await measureDirectly(person)).status, "ready");
  await expireTimes(person.searchId);
  let answered!: () => void;
  const held = new Promise<void>((resolve) => { answered = resolve; });
  asked = [];
  reply = async (res, ask) => { await held; await answer(res, ask); };
  const first = measureDirectly(person, 5_000);
  await until(() => asked.length > 0, "a home whose alert waits is measured again");
  const [late] = await publish([{ ...fitting(6)[5]!, id: "z-late" }]);
  const second = await measureDirectly(person, 300);
  answered();
  await first;
  await quiet();
  assert.match(second.message ?? "", MESSAGE.checking);
  assert.equal((await measureDirectly(person, 5_000)).status, "ready");
  assert.deepEqual(await matched(person.searchId), ids([...homes, late!]));
});

test("measuring steps back in the line for the shared server as soon as nobody waits for it", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(6));
  const asOsrm = createOsrmRoutingAdapter({ baseUrlByMode: { driving: process.env.HOMES_MAPS_OSRM_DRIVING_URL! }, userAgent: "test" });
  const priorities: (string | undefined)[] = [];
  const done: string[] = [];
  const result = await refreshHomesSearchMatches({
    db, search: { id: person.searchId, tenantId: TENANT, participantId: person.participantId, version: 1, desiredTravelMinutes: LIMIT_MINUTES }, answerBy: Date.now() + 500,
    routing: { ...asOsrm, computeRoute: async (input) => { priorities.push(input.priority); await pause(200); return await asOsrm.computeRoute(input); } },
    matchAll: async () => assert.fail("a search with a travel limit is matched home by home"), matchHome: async (id) => { done.push(id); },
  });
  assert.match(result.message ?? "", MESSAGE.checking);
  await until(() => done.length === homes.length, "all homes are measured");
  assert.equal(priorities[0], "refresh");
  assert.equal(priorities.at(-1), "background");
  assert.deepEqual(priorities, [...priorities].sort().reverse(), "once in the background it stays there");
});

test("fifty refreshes at the same time need two looks at the homes, not fifty", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(3));
  let runs = 0;
  const counted = new Proxy(db, { get: (target, name) => {
    const value = Reflect.get(target, name) as unknown;
    if (typeof value !== "function") return value;
    return (...input: unknown[]) => { if (/SELECT reference_latitude, reference_longitude, desired_travel_minutes/.test(String(input[0]))) runs += 1; return (value as (...all: unknown[]) => unknown).apply(target, input); };
  } });
  const done: string[] = [];
  const routing = createOsrmRoutingAdapter({ baseUrlByMode: { driving: process.env.HOMES_MAPS_OSRM_DRIVING_URL! }, userAgent: "test" });
  const results = await Promise.all(Array.from({ length: 50 }, () => refreshHomesSearchMatches({
    db: counted, search: { id: person.searchId, tenantId: TENANT, participantId: person.participantId, version: 1, desiredTravelMinutes: LIMIT_MINUTES }, answerBy: Date.now() + 20_000, routing,
    matchAll: async () => assert.fail("a search with a travel limit is matched home by home"),
    matchHome: async (listingId) => { done.push(listingId); const id = `fifty-${listingId}`; await evaluateHomesListingMatches(db, { tenantId: TENANT, listingId, subscriptionId: person.searchId, routeId: "homes-primary", channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes" }, sourceEventId: id, traceId: id }); },
  })));
  assert.ok(results.every((result) => result.status === "ready"));
  assert.deepEqual(done.sort(), ids(homes));
  assert.equal(runs, 2);
});

test("two refreshes at the same time share one run: no double question, match or alert", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(8));
  reply = async (res, ask) => { await pause(300); await answer(res, ask); };
  await Promise.all([refresh(person), refresh(person)]);
  await until(async () => (await matched(person.searchId)).length === homes.length, "every home is matched");
  await quiet();
  assert.deepEqual(askedPins(), pinsOf(homes));
  assert.deepEqual(await evidence(person.searchId), expectedEvidence(homes));
  await oneAlertEach(person, homes);
});

test("a search that waits for travel times does not hold back the person's other search", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const other = await addSearch(person.participantId, "b", null);
  // The newest search is refreshed first, so the one that waits comes before the other.
  await db.execute("UPDATE homes_search_subscriptions SET updated_at = $1 WHERE id = $2", [new Date(Date.parse(LONG_AGO) + 60_000).toISOString(), person.searchId]);
  const homes = await market(fitting(6));
  reply = (res) => send(res, { code: "Error" }, 500);
  const first = await refresh(person);
  assert.match(first.message ?? "", MESSAGE.unknown);
  assert.deepEqual(await matched(other), ids(homes));
});

test("private pins stay out of answers, logs, alerts and queued messages", { timeout: 60_000 }, async () => {
  const person = await seeker();
  const homes = await market(fitting(6).map((home, index) => ({ ...home, latitude: Number((9.1371823 + index * 0.0007).toFixed(7)), longitude: 7.4519237 })));
  reply = (res, ask) => ask.index === 2 ? send(res, `failed for ${ask.homes[0]!.latitude}`, 500) : answer(res, ask);
  let shown = (await refresh(person)).body;
  await quiet();
  shown += (await refresh(person)).body;
  assert.ok((await matched(person.searchId)).length >= 5);
  shown += printed + JSON.stringify(await db.query("SELECT canonical_payload_json, response_json FROM outbox_commands")) + JSON.stringify(await db.query("SELECT metadata_json FROM homes_connection_events"));
  for (const secret of [...homes.map((home) => String(home.latitude)), "7.4519237", String(WORK.latitude), String(WORK.longitude)]) assert.equal(shown.includes(secret), false, "a private coordinate was shown");
  for (const { url, homes: pins } of asked) {
    assert.equal(url, `/routed-car/route/v1/driving/${WORK.longitude},${WORK.latitude};${pins[0]!.longitude},${pins[0]!.latitude}?overview=false&alternatives=false&steps=false`, "the service receives two points and nothing about the person or the home");
  }
});

test("on a server of our own one request covers up to 100 homes, with the same evidence as one by one", { timeout: 60_000 }, async () => {
  const oneByOne = await seeker();
  const homes = await market(fitting(102));
  await refresh(oneByOne);
  await until(async () => (await matched(oneByOne.searchId)).length === homes.length, "all are matched one by one");
  assert.equal(asked.length, 102);
  ownServerTable(true); asked = [];
  const together = await seeker();
  const first = await refresh(together);
  await until(async () => (await matched(together.searchId)).length === homes.length, first.message ?? "all are matched together");
  assert.deepEqual(asked.map((request) => [request.table, request.homes.length]), [[true, 100], [true, 2]]);
  assert.deepEqual(await evidence(together.searchId), await evidence(oneByOne.searchId));
});

for (const [status, code] of [[500, "Error"], [400, "NoSegment"], [200, "TooBig"]] as const) {
  test(`one home that breaks every request it is in (${status} ${code}) does not hold up its batch`, { timeout: 60_000 }, async () => {
    ownServerTable(true);
    const person = await seeker();
    const tooFar = Array.from({ length: 4 }, (_, index) => ({ id: `z-far-${index}`, latitude: WORK.latitude + 0.11 + index * 0.001, longitude: WORK.longitude }));
    const homes = await market([...fitting(26), ...tooFar]);
    const bad = pinsOf([homes[7]!])[0]!;
    reply = async (res, ask) => pinsOf(ask.homes as Home[]).includes(bad) ? send(res, { code }, status) : await answer(res, ask);
    const shape = () => asked.map((request) => (request.table ? request.homes.length : "one"));
    await refresh(person);
    await quiet();
    assert.deepEqual(await matched(person.searchId), ids(homes.slice(0, 26).filter((home) => home !== homes[7])));
    assert.deepEqual(shape(), [30, ...Array.from({ length: 30 }, () => "one")], "after the batch each home is asked about once");
    await db.execute("UPDATE homes_travel_evidence SET fresh_until = observed_at WHERE listing_id = ANY($1::text[])", [homes.slice(26).map((home) => home.id)]); // Only the homes that are too far away.
    asked = [];
    await refresh(person);
    await quiet();
    assert.deepEqual(shape().sort(), [4, "one"], "the next refresh asks about the bad home by itself");
  });
}

test("a bad home that comes first ends one refresh without a match, and the next refresh gets past it", { timeout: 60_000 }, async () => {
  ownServerTable(true);
  const person = await seeker();
  const homes = await market(fitting(6));
  const bad = pinsOf([homes[0]!])[0]!;
  reply = async (res, ask) => pinsOf(ask.homes as Home[]).includes(bad) ? send(res, { code: "Error" }, 500) : await answer(res, ask);
  const shape = () => asked.map((request) => (request.table ? request.homes.length : "one"));
  await refresh(person);
  await quiet();
  assert.deepEqual([shape(), await matched(person.searchId)], [[6, "one"], []]);
  asked = [];
  await refresh(person);
  await quiet();
  assert.deepEqual([shape(), await matched(person.searchId)], [[5, "one"], ids(homes.slice(1))]);
});

test("a service that is down or refuses is not asked one by one after a failed batch, and the time limit holds there too", { timeout: 60_000 }, async () => {
  const real = performance.now.bind(performance);
  for (const [status, after, questions] of [[500, 99, 2], [403, 99, 1], [500, 4, 4]] as const) {
    ownServerTable(true); asked = [];
    const person = await seeker();
    await market(fitting(12));
    reply = async (res, ask) => {
      if (ask.index === after) performance.now = () => real() + 601_000;
      if (after === 99 || ask.table) send(res, { code: "Error" }, status); else await answer(res, ask);
    };
    try { await refresh(person); await quiet(); } finally { performance.now = real; }
    assert.equal(asked.length, questions, `${status} ${after}`);
  }
});

test("a batch with missing, reordered, estimated or empty rows never gives a home another home's time", { timeout: 60_000 }, async () => {
  type Table = ReturnType<typeof table>;
  const cases: [string, (body: Table) => unknown, number[] | "one by one"][] = [
    ["a row short", (body) => ({ ...body, durations: [body.durations[0]!.slice(1)] }), "one by one"],
    ["fewer homes", (body) => ({ ...body, durations: [body.durations[0]!.slice(0, 3)], distances: [body.distances[0]!.slice(0, 3)], destinations: body.destinations.slice(0, 3) }), "one by one"],
    ["reordered", (body) => ({ ...body, durations: [[...body.durations[0]!].reverse()], distances: [[...body.distances[0]!].reverse()], destinations: [...body.destinations].reverse() }), []],
    ["estimated by the service", (body) => ({ ...body, fallback_speed_cells: [[0, 1]] }), "one by one"],
    ["no destinations", (body) => ({ ...body, destinations: undefined }), "one by one"],
    ["an error code", () => ({ code: "TooBig", message: "Too many table coordinates" }), "one by one"],
    ["two homes without a road", (body) => { body.durations[0]![1] = null; body.distances[0]![4] = null; return body; }, [0, 2, 3, 5]],
    ["one unreadable time", (body) => { body.durations[0]![2] = -1; return body; }, [0, 1, 3, 4, 5]],
  ];
  for (const [name, damage, known] of cases) {
    ownServerTable(true); asked = [];
    const person = await seeker();
    // Far enough apart that every home has its own road point.
    const homes = await market(fitting(6).map((home, index) => ({ ...home, latitude: WORK.latitude + 0.004 * (index + 1) })));
    reply = async (res, ask) => ask.table ? send(res, damage(table(ask.origin, ask.homes))) : await answer(res, ask);
    const first = await refresh(person);
    const oneByOne = known === "one by one";
    await quiet();
    if (!oneByOne) assert.match(first.message ?? "", MESSAGE.unknown, name);
    assert.equal(asked.length, oneByOne ? 7 : 1, name);
    const expected = homes.filter((_, index) => oneByOne || known.includes(index));
    assert.deepEqual(await matched(person.searchId), ids(expected), name);
    assert.deepEqual(await evidence(person.searchId), expectedEvidence(expected), name);
  }
});
