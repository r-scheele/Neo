import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import {
  cancelReminder, completeReminder, createReminder, listReminders, pauseReminder, rescheduleReminder, resumeReminder,
  snoozeReminder, type Reminder, type ReminderActor, type ReminderWhen,
} from "../src/neo-core/reminders";
import { erasePersonalNeoTasks, stopPersonalNeoTasks } from "../src/neo-core/task-privacy";
import { neoTaskNominalAt, normaliseNeoTaskWakeRule } from "../src/neo-core/task-wake-rules";
import { neoTaskWakeOutbox, sweepNeoTaskWakes } from "../src/neo-core/task-wakes";
import { createUser } from "../src/commerce/commerce";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute } from "../src/shared/identity";

const route = { routeId: "synthetic-commerce", tenantId: "neo", domain: "commerce" } as const;
const phone = "+2348019700001";
const otherPhone = "+2348019700002";
const start = "2027-03-01T08:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(start) + minutes * 60_000).toISOString();
const who = (now: string, number = phone): ReminderActor =>
  ({ context: canonicalEntryFromVerifiedRoute(route, number)!, routeId: route.routeId, now });
const once = (minutes: number): ReminderWhen => ({ kind: "once", at: at(minutes) });

async function withDb(check: (db: AppDatabase, reopen: () => AppDatabase, userId: string) => Promise<void>) {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  const others: AppDatabase[] = [];
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: phone, roles: ["buyer"] });
    await createUser(db, { phoneNumber: otherPhone, roles: ["buyer"] });
    await check(db, () => {
      const next = openDatabase(testPostgresDatabaseUrl(), { schema });
      others.push(next);
      return next;
    }, user.id);
  } finally {
    for (const other of others) await other.close();
    await db.close();
  }
}

/** One scheduler pass and every wake it queued, at a chosen instant. */
async function tick(db: AppDatabase, now: string) {
  await sweepNeoTaskWakes(db, now);
  for (let i = 0; i < 10; i += 1) {
    await runDurableWorkerOnce(db, {
      inbox: () => assert.fail("Unexpected inbox work"),
      outbox: () => assert.fail("This test sends nothing"),
      taskWakeOutbox: neoTaskWakeOutbox,
    }, { now, clock: () => now, workerId: "reminder-test" });
  }
}

const sends = (db: AppDatabase) => db.query<{ text: string; version: number; key: string; suppressed: string | null }>(
  `SELECT intent->'data'->>'text' AS text, (intent->'data'->>'version')::int AS version, supersede_key AS key,
     suppressed_reason AS suppressed FROM neo_notification_intents ORDER BY created_at, id`);
const live = async (db: AppDatabase) => (await sends(db)).filter((send) => !send.suppressed);
const create = (db: AppDatabase, when: ReminderWhen, requestId: string = randomUUID(), text = "Drink water") =>
  createReminder(db, who(start), { requestId, text, when });
const press = (reminder: Reminder) => ({ reminderId: reminder.id, expectedVersion: reminder.version, requestId: randomUUID() });
const only = async (db: AppDatabase, now: string) => {
  const all = await listReminders(db, who(now));
  assert.equal(all.length, 1);
  return all[0]!;
};

test("a two-minute reminder is saved once, survives a restart and is published exactly once", () => withDb(async (db, reopen) => {
  const saved = await create(db, once(2), "review-1");
  assert.deepEqual([saved.state, saved.repeat, saved.nextDueAt, saved.zone], ["scheduled", "once", at(2), "Africa/Lagos"]);
  assert.equal((await create(db, once(2), "review-1")).id, saved.id);
  await assert.rejects(create(db, once(3), "review-1"), { code: "conflict" });
  await tick(db, at(1));
  assert.deepEqual(await sends(db), []);

  // The process that queued the wake is gone before it runs.
  await sweepNeoTaskWakes(db, at(2));
  const fresh = reopen();
  await Promise.all([tick(fresh, at(2)), tick(reopen(), at(2))]);
  await tick(fresh, at(3));
  assert.deepEqual(await sends(db), [
    { text: "Drink water", version: (await only(fresh, at(3))).version, key: `reminder:${saved.id}`, suppressed: null }]);
  const after = await only(fresh, at(3));
  assert.ok(after.version > saved.version, "a button from before the round is stale");
  assert.deepEqual([after.state, after.lastSend, after.nextDueAt], ["sending", "sending", undefined]);
}));

test("a time that has passed, another person and a stale button change nothing", () => withDb(async (db) => {
  await assert.rejects(create(db, once(-5)), { code: "invalid" });
  assert.deepEqual(await listReminders(db, who(start)), []);
  const saved = await create(db, once(10));
  assert.deepEqual(await listReminders(db, who(start, otherPhone)), []);
  await assert.rejects(cancelReminder(db, who(start, otherPhone), press(saved)), { code: "not_found" });
  // The same person on another route sees and changes nothing.
  const otherRoute = { ...route, routeId: "synthetic-other" };
  const elsewhere = { context: canonicalEntryFromVerifiedRoute(otherRoute, phone)!, routeId: otherRoute.routeId, now: start };
  // A verified context and a route that disagree are refused, whichever one names this route.
  for (const mixed of [{ ...who(start), routeId: otherRoute.routeId }, { ...elsewhere, routeId: route.routeId }]) {
    await assert.rejects(listReminders(db, mixed), { code: "forbidden" });
    await assert.rejects(createReminder(db, mixed, { requestId: "mixed", text: "No", when: once(10) }), { code: "forbidden" });
  }
  assert.deepEqual(await listReminders(db, elsewhere), []);
  await assert.rejects(cancelReminder(db, elsewhere, press(saved)), { code: "not_found" });
  const moved = await rescheduleReminder(db, who(start), { ...press(saved), when: once(20) });
  await assert.rejects(cancelReminder(db, who(start), press(saved)), { code: "stale" });
  assert.equal((await only(db, start)).state, "scheduled");
  assert.ok(moved.version > saved.version);
}));

test("a changed time replaces the old one and a cancelled reminder never fires", () => withDb(async (db) => {
  const saved = await create(db, once(5));
  const moved = await rescheduleReminder(db, who(start), { ...press(saved), when: once(30) });
  assert.equal(moved.nextDueAt, at(30));
  await tick(db, at(6));
  assert.deepEqual(await sends(db), []);
  const cancel = press(moved);
  assert.equal((await cancelReminder(db, who(at(10)), cancel)).state, "cancelled");
  assert.equal((await cancelReminder(db, who(at(11)), cancel)).state, "cancelled");
  await tick(db, at(31));
  assert.deepEqual(await sends(db), []);
}));

test("cancelling after the wake withdraws the message that has not been sent", () => withDb(async (db) => {
  const saved = await create(db, once(2));
  await tick(db, at(2));
  const due = await only(db, at(2));
  assert.ok(due.version > saved.version);
  await cancelReminder(db, who(at(3)), press(due));
  assert.deepEqual((await sends(db)).map((send) => send.suppressed), ["superseded"]);
}));

test("a daily reminder repeats, holds while paused, and Done does not end it", () => withDb(async (db) => {
  let saved = await create(db, { kind: "daily", local: "2027-03-01T10:00" });
  assert.equal(saved.nextDueAt, "2027-03-01T09:00:00.000Z");
  await tick(db, "2027-03-01T09:00:00.000Z");
  saved = await only(db, "2027-03-01T09:00:00.000Z");
  assert.deepEqual([saved.state, saved.lastSend, saved.nextDueAt], ["scheduled", "sending", "2027-03-02T09:00:00.000Z"]);
  saved = await completeReminder(db, who("2027-03-01T09:05:00.000Z"), press(saved));
  assert.deepEqual([saved.state, saved.nextDueAt], ["scheduled", "2027-03-02T09:00:00.000Z"]);

  saved = await pauseReminder(db, who("2027-03-01T12:00:00.000Z"), press(saved));
  assert.deepEqual([saved.state, saved.nextDueAt], ["paused", undefined]);
  await tick(db, "2027-03-02T09:00:00.000Z");
  assert.equal((await live(db)).length, 0);
  saved = await resumeReminder(db, who("2027-03-02T12:00:00.000Z"), press(saved));
  await tick(db, "2027-03-02T12:00:00.000Z");
  assert.equal((await live(db)).length, 0, "a paused day is not replayed on resume");
  await tick(db, "2027-03-03T09:00:00.000Z");
  assert.equal((await live(db)).length, 1);
}));

test("after an outage a daily reminder sends once, and a one-time reminder a day late is missed", () => withDb(async (db) => {
  const daily = await create(db, { kind: "daily", local: "2027-03-01T10:00" }, "daily", "Take the tablet");
  const single = await create(db, once(2), "single", "Call home");
  await tick(db, "2027-03-05T09:30:00.000Z");
  await tick(db, "2027-03-05T09:31:00.000Z");
  assert.deepEqual((await sends(db)).map((send) => send.text), ["Take the tablet"]);
  const all = await listReminders(db, who("2027-03-05T09:31:00.000Z"));
  assert.equal(all.find((r) => r.id === single.id), undefined, "nothing recent about it");
  assert.equal(all.find((r) => r.id === daily.id)!.nextDueAt, "2027-03-06T09:00:00.000Z");
}));

test("a late reminder inside a day is still sent", () => withDb(async (db) => {
  await create(db, once(2));
  await tick(db, at(180));
  assert.equal((await sends(db)).length, 1);
}));

test("snooze moves a one-time reminder and gives a repeating one a single extra copy", () => withDb(async (db) => {
  const single = await create(db, once(2), "single", "Call home");
  await tick(db, at(2));
  const press1 = press(await only(db, at(2)));
  const snoozed = await snoozeReminder(db, who(at(3)), { ...press1, minutes: 15 });
  assert.deepEqual([snoozed.id, snoozed.state, snoozed.nextDueAt], [single.id, "scheduled", at(18)]);
  await tick(db, at(18));
  assert.equal((await live(db)).length, 1);

  const daily = await create(db, { kind: "daily", local: "2027-03-01T10:00" }, "daily", "Stretch");
  const snooze = { ...press(daily), minutes: 15 };
  const copy = await snoozeReminder(db, who(at(61)), snooze);
  assert.notEqual(copy.id, daily.id);
  assert.equal((await snoozeReminder(db, who(at(62)), snooze)).id, copy.id);
  await tick(db, at(77));
  assert.equal((await sends(db)).filter((send) => send.key === `reminder:${copy.id}`).length, 1);
  await cancelReminder(db, who(at(80)), press((await listReminders(db, who(at(80)))).find((r) => r.id === daily.id)!));
  assert.equal((await sends(db)).filter((send) => send.key === `reminder:${copy.id}` && !send.suppressed).length, 0);
}));

test("Done closes a one-time reminder", () => withDb(async (db) => {
  await create(db, once(2));
  await tick(db, at(2));
  const done = await completeReminder(db, who(at(3)), press(await only(db, at(2))));
  assert.equal(done.state, "done");
  await assert.rejects(snoozeReminder(db, who(at(4)), { ...press(done), minutes: 5 }), { code: "conflict" });
}));

test("monthly keeps its day, using the last day of a shorter month", () => {
  const rule = normaliseNeoTaskWakeRule({ kind: "monthly", local: "2027-01-31T09:00", zone: "Africa/Lagos",
    endsAt: "2028-01-01T00:00:00.000Z", maxOccurrences: 12 });
  assert.deepEqual([0, 1, 2, 3].map((i) => neoTaskNominalAt(rule, i, start)), [
    "2027-01-31T08:00:00.000Z", "2027-02-28T08:00:00.000Z", "2027-03-31T08:00:00.000Z", "2027-04-30T08:00:00.000Z"]);
});

test("a monthly reminder is stored and fires on its day", () => withDb(async (db) => {
  const saved = await create(db, { kind: "monthly", local: "2027-03-28T09:00" }, "rent", "Pay rent");
  assert.equal(saved.nextDueAt, "2027-03-28T08:00:00.000Z");
  assert.equal(saved.anchorLocal, "2027-03-28T09:00");
  await tick(db, "2027-03-28T08:00:00.000Z");
  assert.equal((await only(db, "2027-03-28T08:00:00.000Z")).nextDueAt, "2027-04-28T08:00:00.000Z");
  assert.equal((await sends(db)).length, 1);
}));

test("erasing the person removes their reminders", () => withDb(async (db, _reopen, userId) => {
  await create(db, once(2));
  const requestId = randomUUID();
  await db.transaction(async (tx) => {
    await stopPersonalNeoTasks(tx, userId, requestId, at(1));
    await erasePersonalNeoTasks(tx, userId);
  });
  assert.equal((await db.query("SELECT 1 FROM neo_reminders")).length, 0);
  await tick(db, at(2));
  assert.deepEqual(await sends(db), []);
}));

/** A daily reminder whose 09:00 round has fired, snoozed for 15 minutes at 09:01. */
async function snoozedDaily(db: AppDatabase) {
  await create(db, { kind: "daily", local: "2027-03-01T10:00" }, "daily", "Stretch");
  await tick(db, at(60));
  const due = await only(db, at(60));
  const button = { ...press(due), minutes: 15 };
  return { button, copy: await snoozeReminder(db, who(at(61)), button) };
}
const notices = async (db: AppDatabase, id: string) => (await live(db)).filter((send) => send.key === `reminder:${id}`);

test("pausing a repeating reminder also stops its snoozed copy", () => withDb(async (db) => {
  const { button } = await snoozedDaily(db);
  const parent = (await listReminders(db, who(at(62)))).find((r) => r.id === button.reminderId)!;
  const paused = await pauseReminder(db, who(at(62)), press(parent));
  await assert.rejects(snoozeReminder(db, who(at(63)), { ...press(paused), minutes: 15 }), { code: "conflict" });
  await tick(db, at(77));
  assert.equal((await live(db)).filter((send) => send.key !== `reminder:${parent.id}`).length, 0);
}));

test("one round gives one snooze, and a button from an earlier round is stale", () => withDb(async (db) => {
  const { button, copy } = await snoozedDaily(db);
  await tick(db, at(76));
  assert.equal((await notices(db, copy.id)).length, 1);
  const again = await snoozeReminder(db, who(at(90)), { ...button, requestId: randomUUID() });
  assert.equal(again.id, copy.id);
  await tick(db, at(106));
  // The original was still waiting when it was snoozed, so it was withdrawn and only the copy goes out.
  assert.deepEqual((await sends(db)).filter((send) => send.key === `reminder:${button.reminderId}`)
    .map((send) => send.suppressed), ["superseded"]);
  assert.deepEqual((await notices(db, copy.id)).map((send) => send.suppressed), [null]);
  assert.equal((await db.query("SELECT 1 FROM neo_reminders WHERE snoozed_from = $1", [button.reminderId])).length, 1);

  await tick(db, "2027-03-02T09:00:00.000Z");
  await assert.rejects(completeReminder(db, who("2027-03-02T09:01:00.000Z"), { ...button, requestId: randomUUID() }),
    { code: "stale" });
}));

test("a caller cannot link a new reminder to another one", () => withDb(async (db) => {
  const first = await create(db, once(10));
  await createReminder(db, who(start), { requestId: "linked", text: "Other", when: once(20), snoozedFrom: first.id } as never);
  assert.equal((await db.query("SELECT 1 FROM neo_reminders WHERE snoozed_from IS NOT NULL")).length, 0);
}));
