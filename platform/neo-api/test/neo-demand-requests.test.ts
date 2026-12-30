import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { after, before, beforeEach, test } from "node:test";

import { createUser, getUser } from "../src/commerce/commerce";
import {
  changeDemandRequest, createDemandRequest, DEMAND_MAX_OPEN, editDemandRequest, eraseParticipantDemandRequests,
  getDemandRequest, listDemandRequests, listMatchableDemand, lockCurrentDemand, parseDemandRequirements, withinPriceCeiling,
  type DemandRequirements,
} from "../src/neo-core/demand-requests";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { createPrivacyDeletionRequest } from "../src/shared/privacy";

// Captured before any transaction opens.
const outside = AsyncLocalStorage.snapshot();
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const DAY = 86_400_000;
const TANKE: DemandRequirements = {
  product: "iPhone 13", storageGb: 128, condition: "used",
  location: { area: "Tanke, Ilorin", flexibility: "within_radius", radiusKm: 5 },
  priceCeiling: { amountMinor: 37_000_000, currency: "NGN", boundary: "below" },
};
let db: AppDatabase;
let phones = 0;

before(async () => { db = openTestDatabase(); await runMigrations(db); });
after(async () => { await db?.close(); });
beforeEach(async () => { await db.execute("TRUNCATE neo_item_matches, neo_demand_requests, neo_demand_request_sources"); });

const person = async () => (await createUser(db, { phoneNumber: `+23480955${String(++phones).padStart(5, "0")}`, roles: ["buyer"], name: "Wanting" })).id;
const create = (owner: string, requirements: unknown = TANKE, sourceKey = "message-1", now = NOW) =>
  createDemandRequest(db, owner, { requirements, sourceKey }, now);
const act = (owner: string, id: string, action: Parameters<typeof changeDemandRequest>[3], version: number, now = NOW) =>
  changeDemandRequest(db, owner, id, action, version, now);
async function confirmed(owner: string, requirements: unknown = TANKE, sourceKey = "message-1") {
  const { request } = await create(owner, requirements, sourceKey);
  return await act(owner, request.id, "confirm", request.version);
}
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const count = async (table: string) => (await db.queryOne<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`))!.count;

test("a Tanke iPhone request is saved before any supply exists and survives a restart", async () => {
  const owner = await person();
  // A second database handle on the same schema stands in for a restarted process.
  const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
  const saved = await confirmed(owner);
  const restarted = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const read = await getDemandRequest(restarted, owner, saved.id, NOW);
    assert.equal(read.state, "active");
    assert.deepEqual(read.requirements, { ...TANKE, notify: "none" });
    assert.equal(read.expiresAt, new Date(NOW + 30 * DAY).toISOString());
    assert.deepEqual((await listMatchableDemand(restarted, { now: NOW })).map((item) => [item.requestId, item.participantId, item.version]),
      [[saved.id, owner, 2]]);
  } finally { await restarted.close(); }
  // Saving a request grants no permission to message anyone.
  for (const table of ["neo_notification_permissions", "neo_notification_preferences", "neo_notification_intents"]) assert.equal(await count(table), 0);
});

test("below and at most differ exactly at the ceiling, and no limit differs from not asked", () => {
  const amountMinor = 37_000_000;
  assert.equal(withinPriceCeiling({ amountMinor, currency: "NGN", boundary: "below" }, amountMinor), false);
  assert.equal(withinPriceCeiling({ amountMinor, currency: "NGN", boundary: "below" }, amountMinor - 1), true);
  assert.equal(withinPriceCeiling({ amountMinor, currency: "NGN", boundary: "at_most" }, amountMinor), true);
  assert.equal(withinPriceCeiling({ amountMinor, currency: "NGN", boundary: "at_most" }, amountMinor + 1), false);
  assert.equal(withinPriceCeiling(null, amountMinor), true);
  assert.equal(withinPriceCeiling(undefined, amountMinor), false);
});

test("missing details stay missing and block confirmation until answered", async () => {
  const owner = await person();
  const { request } = await create(owner, { product: "iPhone 13" });
  assert.deepEqual(request.missing, ["condition", "location", "priceCeiling"]);
  await assert.rejects(act(owner, request.id, "confirm", 1), code("invalid_input"));
  assert.deepEqual(await listMatchableDemand(db, { now: NOW }), []);
  const completed = await editDemandRequest(db, owner, request.id, { requirements: { ...TANKE, priceCeiling: null }, expectedVersion: 1 }, NOW);
  assert.deepEqual(completed.missing, []);
  const active = await act(owner, request.id, "confirm", completed.version);
  assert.equal(active.state, "active");
  await assert.rejects(editDemandRequest(db, owner, request.id, { requirements: { product: "iPhone 13" }, expectedVersion: active.version }, NOW),
    code("invalid_input"));
});

test("ambiguous or unsafe values are refused, never guessed", () => {
  const ceiling = TANKE.priceCeiling!;
  for (const bad of [
    { priceCeiling: { amountMinor: ceiling.amountMinor, currency: "NGN" } },
    { priceCeiling: { ...ceiling, amountMinor: 370.5 } },
    { priceCeiling: { ...ceiling, currency: "USD" } },
    { priceCeiling: 370_000 },
    { condition: "fair" },
    { storageGb: "128GB" },
    { location: { area: "Tanke" } },
    { location: { area: "Tanke", flexibility: "within_radius" } },
    { location: { area: "Tanke", flexibility: "this_area", radiusKm: 3 } },
    { notify: "whatsapp_me" },
    { product: "iPhone 13, call 0803 123 4567" },
    { size: "ada@example.com" },
    { colour: "blue" },
  ]) assert.throws(() => parseDemandRequirements(bad), code("invalid_input"), JSON.stringify(bad));
  assert.equal(parseDemandRequirements({ product: "  iPhone   13 " }).product, "iPhone 13");
});

test("a redelivered message and a repeated want create nothing new, even at once", async () => {
  const owner = await person();
  const [first, second, third] = await Promise.all([create(owner), create(owner), create(owner, TANKE, "message-2")]);
  assert.equal(new Set([first.request.id, second.request.id, third.request.id]).size, 1);
  assert.equal([first, second, third].filter((result) => !result.duplicate).length, 1);
  assert.equal(await count("neo_demand_requests"), 1);
  // A different price is the same want; a different storage size is another.
  assert.equal((await create(owner, { ...TANKE, priceCeiling: null }, "message-3")).duplicate, true);
  const bigger = await create(owner, { ...TANKE, storageGb: 256 }, "message-4");
  assert.equal(bigger.duplicate, false);
  await assert.rejects(editDemandRequest(db, owner, bigger.request.id, { requirements: TANKE, expectedVersion: 1 }, NOW), code("duplicate"));
});

test("a want that was only deduplicated cannot reopen a cancelled request when delivered again", async () => {
  const owner = await person();
  const original = (await create(owner, TANKE, "first")).request;
  assert.equal((await create(owner, TANKE, "second")).duplicate, true);
  const cancelled = await act(owner, original.id, "cancel", original.version);
  for (const source of ["second", "first", "second"]) {
    assert.deepEqual(await create(owner, TANKE, source), { request: cancelled, duplicate: true }, source);
  }
  assert.equal(await count("neo_demand_requests"), 1);
  // A new event is a new wish.
  assert.equal((await create(owner, TANKE, "third")).duplicate, false);
});

test("a deduplicated event stays tied to its request after that request is edited", async () => {
  const owner = await person();
  const original = (await create(owner, TANKE, "first")).request;
  await create(owner, TANKE, "second");
  const edited = await editDemandRequest(db, owner, original.id, { requirements: { ...TANKE, storageGb: 256 }, expectedVersion: 1 }, NOW);
  assert.deepEqual(await create(owner, TANKE, "second"), { request: edited, duplicate: true });
  assert.equal(await count("neo_demand_requests"), 1);
  assert.equal((await create(owner, TANKE, "third")).duplicate, false);
});

test("open requests stay listed however many finished ones are newer", async () => {
  const owner = await person();
  const kept = await confirmed(owner, TANKE, "kept");
  for (let index = 0; index < 100; index += 1) {
    const { request } = await create(owner, { product: "Fridge" }, `gone-${index}`, NOW + index + 1);
    await act(owner, request.id, "cancel", request.version, NOW + index + 1);
  }
  const listed = await listDemandRequests(db, owner, NOW + 200);
  assert.equal(listed.length, 100);
  assert.equal(listed[0]?.id, kept.id);
});

test("nobody else can read, change or learn of a request", async () => {
  const owner = await person(), other = await person();
  const saved = await confirmed(owner);
  await assert.rejects(getDemandRequest(db, other, saved.id, NOW), code("not_found"));
  await assert.rejects(editDemandRequest(db, other, saved.id, { requirements: { ...TANKE, priceCeiling: null }, expectedVersion: 2 }, NOW), code("not_found"));
  for (const action of ["confirm", "pause", "resume", "cancel", "fulfil"] as const) {
    await assert.rejects(act(other, saved.id, action, 2), code("not_found"));
  }
  assert.deepEqual(await listDemandRequests(db, other, NOW), []);
  assert.deepEqual(await getDemandRequest(db, owner, saved.id, NOW), saved);
});

test("edit, pause, resume and cancel change what matching may use", async () => {
  const owner = await person();
  const saved = await confirmed(owner);
  const current = (version: number) => db.transaction((tx) => lockCurrentDemand(tx, saved.id, version, NOW));
  assert.equal((await current(2))?.requestId, saved.id);
  const edited = await editDemandRequest(db, owner, saved.id, {
    requirements: { ...TANKE, priceCeiling: { ...TANKE.priceCeiling!, boundary: "at_most" } }, expectedVersion: 2,
  }, NOW);
  assert.equal(edited.version, 3);
  assert.equal(await current(2), undefined, "an edit outdates earlier matches");
  await assert.rejects(editDemandRequest(db, owner, saved.id, { requirements: TANKE, expectedVersion: 2 }, NOW), code("conflict"));

  const paused = await act(owner, saved.id, "pause", edited.version);
  assert.equal(paused.state, "paused");
  assert.deepEqual(await act(owner, saved.id, "pause", edited.version), paused);
  assert.equal(await current(paused.version), undefined);
  await assert.rejects(act(owner, saved.id, "resume", 2), code("conflict"));
  const resumed = await act(owner, saved.id, "resume", paused.version);
  assert.equal(resumed.state, "active");

  assert.equal((await act(owner, saved.id, "cancel", resumed.version)).state, "cancelled");
  assert.deepEqual(await listMatchableDemand(db, { now: NOW }), []);
  await assert.rejects(act(owner, saved.id, "resume", resumed.version + 1), code("conflict"));
  assert.equal((await create(owner, TANKE, "message-2")).duplicate, false, "a cancelled want can be asked again");
});

test("a replayed or stale action cannot undo a later choice, and a fresh stop applies at once", async () => {
  const owner = await person();
  const saved = await confirmed(owner);
  const paused = await act(owner, saved.id, "pause", saved.version);
  const resumed = await act(owner, saved.id, "resume", paused.version);

  // The first pause delivered again, and cancellations issued before the resume.
  await assert.rejects(act(owner, saved.id, "pause", saved.version), code("conflict"));
  await assert.rejects(act(owner, saved.id, "cancel", saved.version), code("conflict"));
  await assert.rejects(act(owner, saved.id, "cancel", paused.version), code("conflict"));
  // A repeat whose outcome already holds succeeds and changes nothing.
  assert.deepEqual(await act(owner, saved.id, "resume", paused.version), resumed);
  assert.deepEqual(await getDemandRequest(db, owner, saved.id, NOW), resumed);

  const stopped = await act(owner, saved.id, "pause", resumed.version);
  assert.equal(stopped.state, "paused");
  assert.deepEqual(await act(owner, saved.id, "pause", saved.version), stopped);
  const cancelled = await act(owner, saved.id, "cancel", stopped.version);
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual(await act(owner, saved.id, "cancel", saved.version), cancelled);
});

test("an expired request stops matching, cannot resume and frees its slot", async () => {
  const owner = await person();
  const saved = await confirmed(owner);
  const later = NOW + 31 * DAY;
  assert.equal((await getDemandRequest(db, owner, saved.id, later)).state, "expired");
  assert.deepEqual(await listMatchableDemand(db, { now: later }), []);
  assert.equal(await db.transaction((tx) => lockCurrentDemand(tx, saved.id, saved.version, later)), undefined);
  await assert.rejects(act(owner, saved.id, "pause", saved.version, later), code("conflict"));
  assert.equal((await create(owner, TANKE, "message-2", later)).duplicate, false);
  await assert.rejects(createDemandRequest(db, owner, { requirements: { product: "Fridge" }, sourceKey: "old", expiresAt: new Date(NOW).toISOString() }, NOW),
    code("invalid_input"));
});

test("open requests are bounded and matching pages through all of them", async () => {
  const owner = await person();
  for (let index = 0; index < DEMAND_MAX_OPEN; index += 1) await confirmed(owner, { ...TANKE, storageGb: index + 1 }, `message-${index}`);
  await assert.rejects(create(owner, { ...TANKE, storageGb: 999 }, "one-more"), code("limit"));
  const first = await listMatchableDemand(db, { now: NOW, limit: 15 });
  const rest = await listMatchableDemand(db, { now: NOW, limit: 15, after: first.at(-1)!.requestId });
  assert.equal(new Set([...first, ...rest].map((item) => item.requestId)).size, DEMAND_MAX_OPEN);
});

test("a pending deletion hides requests and erasure removes only that person's", async () => {
  const owner = await person(), other = await person();
  const saved = await confirmed(owner);
  await confirmed(other);
  await createPrivacyDeletionRequest(db, { userId: owner, phoneNumber: (await getUser(db, owner)).phoneNumber });
  assert.deepEqual((await listMatchableDemand(db, { now: NOW })).map((item) => item.participantId), [other]);
  assert.equal(await db.transaction((tx) => lockCurrentDemand(tx, saved.id, saved.version, NOW)), undefined);
  await assert.rejects(listDemandRequests(db, owner, NOW), code("unavailable"));
  await assert.rejects(create(owner, { product: "Fridge" }, "after-deletion"), code("unavailable"));
  await eraseParticipantDemandRequests(db, owner);
  assert.deepEqual((await db.query<{ participant_id: string }>("SELECT participant_id FROM neo_demand_requests")).map((row) => row.participant_id), [other]);
});

test("the audit trail records actions without the request's contents", async () => {
  const owner = await person();
  const saved = await confirmed(owner);
  const rows = await db.query<{ action: string; after_snapshot: string }>(
    "SELECT action, after_snapshot FROM audit_logs WHERE entity_id = $1 ORDER BY created_at, id", [saved.id]);
  assert.deepEqual(rows.map((row) => row.action).sort(), ["neo_demand_request.confirm", "neo_demand_request.created"]);
  assert.ok(rows.every((row) => !/iphone|tanke|37000000/i.test(row.after_snapshot)));
});

test("a locked match holds back a concurrent pause until it is done", async () => {
  const owner = await person();
  const saved = await confirmed(owner);
  const events: string[] = [];
  let pausing: Promise<unknown> | undefined;
  await db.transaction(async (tx) => {
    assert.ok(await lockCurrentDemand(tx, saved.id, saved.version, NOW));
    // Started outside this transaction's async context, so it runs on its own connection.
    pausing = outside(() => act(owner, saved.id, "pause", saved.version).then(() => events.push("paused")));
    await new Promise((resolve) => setTimeout(resolve, 300));
    events.push("match recorded");
  });
  await pausing;
  assert.deepEqual(events, ["match recorded", "paused"]);
});
