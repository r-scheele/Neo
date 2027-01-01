import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { recordReminderBudget, reminderBudgetPermission, revokeReminderBudget, stagingReminderBudgetPermission,
  stagingReminderDelivery, type ReminderBudget } from "../src/entry/item-alert-budget";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { releaseUnsentCostReservation } from "../src/shared/costs/budgets";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import type { NotificationReservation } from "../src/shared/notifications/dispatch";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";

const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-primary", channel: "whatsapp", provider: "meta",
  accountId: "10002", addressId: "20002", tenantId: "neo", domain: "commerce", environment: "staging",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: { displayAddress: "+2348019700001", credentialProfileId: "fixture", credentialVersion: "v1",
    featureProfileId: "fixture", templateProfileId: "fixture", flowProfileId: "fixture", evidenceProfileId: "fixture" },
});
const listed = "+2348019700021", unlisted = "+2348019700024";
const closed = { APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: false, STAGING_ALLOWED_RECIPIENT_PHONES: [listed],
  CLOSED_BETA_PHONE_NUMBERS: [listed] } as unknown as RuntimeEnv;
const open = { APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: true } as RuntimeEnv;

const send = (overrides: Partial<NotificationReservation> = {}): NotificationReservation => ({
  deliveryId: randomUUID(), attemptId: randomUUID(), intents: [], estimatedMinor: 7, at: new Date().toISOString(),
  provider: "meta", routeId: route.routeId, routeBinding: "binding", environment: "staging", category: "service", ...overrides,
});

async function withApproval(action: (db: AppDatabase, budget: ReminderBudget, manager: string) => Promise<void>, capMinor = 70) {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    const manager = (await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute(route, listed)!))!.userId;
    const payer = (await createNeoWorkspace(db, { actorUserId: manager, name: "Reminder payer", environment: "staging" })).id;
    await action(db, { reference: "reminders-1", approvedByUserId: manager, payerWorkspaceId: payer, environment: "staging",
      routeId: route.routeId, routeBinding: "binding", categories: ["service"], period: "day", capMinor,
      effectiveAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, manager);
  } finally {
    await db.close();
  }
}

test("a reminder approval is service only, names no recipient and is read only on staging", () => {
  const approval = { reference: "a", approvedByUserId: "u", payerWorkspaceId: "w", environment: "staging", routeId: "r",
    routeBinding: "b", categories: ["service"], period: "day", capMinor: 1,
    effectiveAt: "2026-12-31T00:00:00Z", expiresAt: "2027-01-01T00:00:00Z" };
  assert.equal(stagingReminderBudgetPermission(open, JSON.stringify(approval))?.expiresAt, approval.expiresAt);
  for (const value of [undefined, "", "not json", "null", ...[{ environment: "test" }, { categories: ["marketing"] },
    { categories: ["service", "marketing"] }, { recipients: [listed] }, { capMinor: 0 }]
    .map((change) => JSON.stringify({ ...approval, ...change }))]) {
    assert.equal(stagingReminderBudgetPermission(open, value), undefined, String(value));
  }
  assert.equal(stagingReminderBudgetPermission({ APP_ENV: "production" } as RuntimeEnv, JSON.stringify(approval)), undefined);
});

test("the server passes the zero proof, the paid approval, both or neither", () => {
  const zero = { routeId: "commerce-primary", zeroCharge: true };
  const budget = { routeId: "commerce-primary" } as ReturnType<typeof reminderBudgetPermission>;
  assert.equal(stagingReminderDelivery(undefined, undefined), undefined);
  assert.equal(stagingReminderDelivery(zero, undefined), zero);
  assert.deepEqual(stagingReminderDelivery(undefined, budget), { routeId: "commerce-primary", budget });
  assert.deepEqual(stagingReminderDelivery(zero, budget), { ...zero, budget });
  assert.equal(stagingReminderDelivery(zero, { ...budget, routeId: "other" }), zero);
});

test("money is held only under the recorded approval, and a released hold cannot be replayed", () =>
  withApproval(async (db, budget) => {
    const permission = reminderBudgetPermission(budget);
    const holds = async () => (await db.query("SELECT id FROM neo_cost_reservations")).length;
    const reserve = (value: NotificationReservation) => db.transaction((tx) => permission.reserve(tx, listed, value));
    const held = (value: NotificationReservation) => db.transaction((tx) => permission.heldMinor(tx, listed, value.deliveryId, value.attemptId));
    const allows = (ngnMinor: number, dueAt?: string) => db.transaction((tx) => permission.allowsCost(tx, listed, ngnMinor, dueAt));

    const first = send();
    assert.equal(await allows(7), false, "naming an approval approves nothing");
    assert.equal(await reserve(first), false);
    assert.equal(await recordReminderBudget(db, budget), true);
    assert.equal(await recordReminderBudget(db, budget), false);

    assert.equal(await allows(7), true);
    assert.equal(await allows(7, budget.expiresAt), false, "due after the approval ends");
    assert.equal(await holds(), 0, "a preview holds nothing");
    for (const wrong of [send({ estimatedMinor: null }), send({ category: "marketing" }), send({ routeId: "other" }),
      send({ routeBinding: "other" }), send({ environment: "test" }), send({ provider: "other" })]) {
      assert.equal(await reserve(wrong), false);
    }
    assert.equal(await holds(), 0);

    assert.equal(await reserve(first), true);
    assert.equal(await reserve(first), true, "the same open hold");
    assert.equal(await reserve({ ...first, estimatedMinor: 8 }), false, "more than was held");
    assert.equal(await holds(), 1);
    assert.equal(await held(first), 7);
    await releaseUnsentCostReservation(db, first.deliveryId, first.attemptId);
    assert.equal(await held(first), null);
    assert.equal(await reserve(first), false, "a released hold keeps no room");
  }));

test("the cap holds under concurrent sends and revocation ends every check", () => withApproval(async (db, budget, manager) => {
  await recordReminderBudget(db, budget);
  const permission = reminderBudgetPermission(budget);
  const sends = Array.from({ length: 6 }, () => send());
  const results = await Promise.all(sends.map((value) => db.transaction((tx) => permission.reserve(tx, listed, value))));
  assert.equal(results.filter(Boolean).length, 2, "two holds of 7 fit a cap of 20");
  const open = sends[results.indexOf(true)]!;
  const held = () => db.transaction((tx) => permission.heldMinor(tx, listed, open.deliveryId, open.attemptId));
  assert.equal(await held(), 7);
  assert.equal(await revokeReminderBudget(db, budget, manager), true);
  assert.equal(await held(), null);
  assert.equal(await db.transaction((tx) => permission.allowsCost(tx, listed, 0)), false);
  assert.equal(await db.transaction((tx) => permission.reserve(tx, listed, send())), false);
}, 20));

test("closed staging requires both lists before money is offered or held", () => withApproval(async (db, budget) => {
  await recordReminderBudget(db, budget);
  const wrapped = (env: RuntimeEnv) => stagingReminderBudgetPermission(env, JSON.stringify(budget))!;
  const reserve = (env: RuntimeEnv, phone: string) => db.transaction((tx) => wrapped(env).reserve(tx, phone, send()));
  assert.equal(await db.transaction((tx) => wrapped(closed).allowsCost(tx, unlisted, 7)), false);
  assert.equal(await reserve(closed, unlisted), false);
  assert.equal((await db.query("SELECT id FROM neo_cost_reservations")).length, 0);
  assert.equal(await reserve(closed, listed), true);
  assert.equal(await reserve(open, unlisted), true);
}));

const reminderFor = async (db: AppDatabase, phone: string, { minutesAgo = 0, snoozedFrom = null as string | null, kind = "once" } = {}) => {
  const participantId = (await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute(route, phone)!))!.userId;
  const taskId = randomUUID();
  await db.transaction(async (tx) => {
    // Only the reminder row matters here, so its task is not built.
    await tx.execute("SET LOCAL session_replication_role = replica");
    await tx.execute(`INSERT INTO neo_reminders (task_id, participant_id, route_id, request, snoozed_from, created_at)
      VALUES ($1,$2,$3,$4,$5,$6)`, [taskId, participantId, route.routeId, JSON.stringify({ when: { kind } }), snoozedFrom,
      new Date(Date.now() - minutesAgo * 60_000).toISOString()]);
  });
  return send({ intents: [{ eventType: "reminder", taskId, participantId }] as unknown as NotificationReservation["intents"] });
};

test("a one-time approval holds money for one send to one account, whatever becomes of it", () => withApproval(async (db, base) => {
  const budget: ReminderBudget = { ...base, once: { recipient: listed } };
  assert.equal(await recordReminderBudget(db, budget), true);
  const permission = reminderBudgetPermission(budget);
  const reserve = (value: NotificationReservation, phone = listed) => db.transaction((tx) => permission.reserve(tx, phone, value));
  const allows = (phone = listed) => db.transaction((tx) => permission.allowsCost(tx, phone, 7));
  assert.equal(await allows(), true);
  assert.equal(await allows(unlisted), false, "another account is not offered it");
  const theirs = await reminderFor(db, unlisted);
  for (const [wrong, phone, why] of [
    [theirs, unlisted, "another account"], [theirs, listed, "another account's reminder"],
    [await reminderFor(db, listed, { minutesAgo: 5 }), listed, "confirmed before the approval"],
    [await reminderFor(db, listed, { snoozedFrom: "earlier" }), listed, "a snoozed copy"],
    [await reminderFor(db, listed, { kind: "daily" }), listed, "a repeating reminder"],
    [send(), listed, "no reminder named"]] as const) {
    assert.equal(await reserve(wrong, phone), false, why);
  }
  assert.equal((await db.query("SELECT id FROM neo_cost_reservations")).length, 0);

  const first = await reminderFor(db, listed);
  // The same reminder reached by two workers at once.
  const rival = { ...first, deliveryId: randomUUID(), attemptId: randomUUID() };
  // The first transaction stays open until the database reports the second waiting behind it, so the two overlap.
  let commit = () => {};
  const gate = new Promise<void>((resolve) => { commit = resolve; });
  let winner = Promise.resolve();
  const holding = new Promise<number>((resolve, reject) => {
    winner = db.transaction(async (tx) => {
      assert.equal(await permission.reserve(tx, listed, first), true);
      resolve((await tx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
      await gate;
    });
    winner.catch(reject);
  });
  let second: Promise<boolean> | undefined;
  try {
    const pid = await holding;
    let settled = false;
    const done = () => { settled = true; };
    second = reserve(rival);
    second.then(done, done);
    const deadline = Date.now() + 30_000;
    while (!settled && !await db.queryOne("SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [pid])) {
      assert.ok(Date.now() < deadline, "the second attempt neither finished nor waited");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    commit();
    await Promise.allSettled([winner, second]);
  }
  await winner;
  assert.equal(await second, false, "an attempt that overlaps the first is refused");
  const held = first;
  assert.equal(await reserve(held), true, "a replay of the same attempt");
  const heldFor = (phone: string) => db.transaction((tx) => permission.heldMinor(tx, phone, held.deliveryId, held.attemptId));
  assert.equal(await heldFor(listed), 7);
  assert.equal(await heldFor(unlisted), null);
  assert.equal(await reserve({ ...held, attemptId: randomUUID() }), false, "no second attempt");
  await releaseUnsentCostReservation(db, held.deliveryId, held.attemptId);
  assert.equal(await reserve(held), false, "a released hold is not restored");
  assert.equal(await reserve({ ...held, attemptId: randomUUID() }), false, "a released hold still used the approval");
  assert.equal(await allows(), false);
}));

test("a one-time approval refuses to choose between two reminders", () => withApproval(async (db, base) => {
  const budget: ReminderBudget = { ...base, once: { recipient: listed } };
  assert.equal(await recordReminderBudget(db, budget), true);
  const permission = reminderBudgetPermission(budget);
  for (const value of [await reminderFor(db, listed), await reminderFor(db, listed)]) {
    assert.equal(await db.transaction((tx) => permission.reserve(tx, listed, value)), false);
  }
  assert.equal((await db.query("SELECT id FROM neo_cost_reservations")).length, 0);
}));

test("a one-time approval names one number and is never combined with a zero-charge proof", () => {
  const approval = { reference: "a", approvedByUserId: "u", payerWorkspaceId: "w", environment: "staging", routeId: "commerce-primary",
    routeBinding: "b", categories: ["service"], period: "day", capMinor: 1,
    effectiveAt: "2026-12-31T00:00:00Z", expiresAt: "2027-01-01T00:00:00Z" };
  for (const once of [null, {}, { recipient: "" }, { recipient: "08012345678" }]) {
    assert.equal(stagingReminderBudgetPermission(open, JSON.stringify({ ...approval, once })), undefined, JSON.stringify(once));
  }
  const budget = stagingReminderBudgetPermission(open, JSON.stringify({ ...approval, once: { recipient: listed } }))!;
  assert.deepEqual(stagingReminderDelivery({ routeId: "commerce-primary", zeroCharge: true }, budget), { routeId: "commerce-primary", budget });
});
