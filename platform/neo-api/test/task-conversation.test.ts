import { activityReply } from "../../../whatsapp/neo-commerce/src/activity-turn";
import { alertRoute } from "./neo-demand-receipt-fixture";
import { receiveInboxEvent } from "../src/shared/durable-queue";
import { recordNotificationIngress, getNotificationPermission, getNotificationPreferences, setNotificationPreferences } from "../src/shared/notifications/preferences";
import { listReminders } from "../src/neo-core/reminders";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { canonicalEntryFromVerifiedRoute } from "../src/shared/identity";
import { insertFixtureUser } from "./canonical-participant-fixture";
import { taskConversation, taskConversationIntent } from "../../../whatsapp/neo-commerce/src/task-conversation";
import { reminderRequest } from "../../../whatsapp/neo-commerce/src/reminder-request";

const now = "2026-12-31T09:00:21.000Z";
const water = "Remind me in 2 minutes to drink water.";
test("relative times use receipt, local calendar dates and explicit repeat cadence", () => {
  const parse = (s: string) => reminderRequest(s, now, "Africa/Lagos");
  assert.deepEqual(parse(water), { text: "drink water", when: { kind: "once", at: "2026-12-31T09:02:21.000Z" } });
  assert.deepEqual(parse("Remind me to call my landlord in five minutes."), { text: "call my landlord", when: { kind: "once", at: "2026-12-31T09:05:21.000Z" } });
  assert.deepEqual(parse("Remind me tomorrow at 10am to pay my electricity bill."), { text: "pay my electricity bill", date: "tomorrow", when: { kind: "once", at: "2027-01-01T09:00:00.000Z" } });
  assert.deepEqual(parse("Every Friday at 6pm, remind me to send my weekly report."), { text: "send my weekly report", date: "every friday", when: { kind: "weekly", local: "2027-01-01T18:00" } });
  assert.deepEqual(parse("Remind me on the 28th of every month at 9am to pay rent"), { text: "pay rent", date: "on the 28th of every month", when: { kind: "monthly", local: "2027-01-28T09:00" } });
  assert.equal(parse("Remind me tomorrow at 6 to call").when, undefined);
  assert.equal(parse("Remind me 30 minutes before Arsenal’s next match").when, undefined);
});

test("an hour and a minute count from receipt without guessing unknown quantities", () => {
  const parse = (s: string) => reminderRequest("Remind me " + s, now, "Africa/Lagos");
  assert.deepEqual(parse("in an hour about Arsenal’s next match"), {
    text: "about Arsenal’s next match", when: { kind: "once", at: "2026-12-31T10:00:21.000Z" },
  });
  assert.deepEqual(parse("in a minute to call"), { text: "call", when: { kind: "once", at: "2026-12-31T09:01:21.000Z" } });
  assert.equal(parse("in an hour and a half to check the next match").when, undefined);
  assert.deepEqual(parse("in 90 minutes to check the next match").when, { kind: "once", at: "2026-12-31T10:30:21.000Z" });
  assert.equal(parse("in an hour 30 minutes to call").when, undefined);
  assert.equal(parse("in an hour to buy 30 eggs").text, "buy 30 eggs");
  for (const request of ["in several hours to call", "in an hours to call", "in an hour before the next match", "in an hour next week"]) {
    assert.equal(parse(request).when, undefined, request);
  }
});

test("an explicit reminder time does not depend on the next match kickoff", () => {
  const parse = (s: string) => reminderRequest("Remind me " + s, now, "Africa/Lagos");
  assert.deepEqual(parse("tomorrow at 8pm to check the next match"), {
    text: "check the next match", date: "tomorrow", when: { kind: "once", at: "2027-01-01T19:00:00.000Z" },
  });
  for (const request of ["next Tuesday at 8pm to check the match", "next week at 8pm to check the match",
    "at 8pm before the next match", "at 8pm after the next match", "to check the next match", "next match at 8pm"]) {
    assert.equal(parse(request).when, undefined, request);
  }
});

test("one-off weekdays use the next future local time, including across New Year", () => {
  const parse = (s: string) => reminderRequest(s, "2026-12-31T11:00:00.000Z", "Africa/Lagos");
  assert.deepEqual(parse("Remind me on Tuesday at 8pm to watch the match"), {
    text: "watch the match", date: "on tuesday", when: { kind: "once", at: "2027-01-05T19:00:00.000Z" },
  });
  assert.deepEqual(parse("Remind me Thursday at 1pm to call").when, { kind: "once", at: "2026-12-31T12:00:00.000Z" });
  assert.deepEqual(parse("Remind me on Thursday at 9am to call").when, { kind: "once", at: "2027-01-07T08:00:00.000Z" });
  assert.equal(parse("Remind me at 1pm to stay out of the sun").text, "stay out of the sun");
  assert.equal(parse("Remind me to watch the match Tue at 8pm").when, undefined);
  assert.equal(parse("Remind me on Tuesday the 12th at 8pm to call Mum").when, undefined);
  assert.equal(parse("Remind me on Tuesday at 8pm to buy 12 eggs").text, "buy 12 eggs");
  for (const day of ["Tuesday or Friday", "next Tuesday", "Tue", "Tuesday and tomorrow", "Tuesday 12 January", "Tuesday, Jan 12", "Tuesday 12/01", "Tuesday, 12th", "Tuesday the 12", "Tuesday 12"]) {
    assert.equal(parse("Remind me on " + day + " at 8pm to call").when, undefined);
  }
});

test("a private review binds user, route, time and permission before one durable save", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const route = { tenantId: "neo", routeId: "chat", domain: "commerce" as const };
  const phone = "+2348019600001";
  await insertFixtureUser(db, "owner", phone);
  const actor = { ...route, userId: "owner", context: canonicalEntryFromVerifiedRoute(route, phone)!, now, deliveryAvailable: true };
  const send = (text?: string, choiceId?: string, userId = "owner") =>
    db.transaction(tx => taskConversation(tx, { ...actor, eventId: randomUUID(), userId, text, choiceId }));
  assert.equal(await taskConversationIntent(db, { ...actor, text: "buy milk" }), false);
  const granted = async () => (await getNotificationPermission(db, "owner", "purpose", "task_updates"))?.granted;
  assert.match((await send("Remind me on Tuesday to watch the match"))!.body, /What time/);
  const weekday = await send("at 8pm");
  assert.match(weekday!.body, /^watch the match\n2027-01-05 at 20:00 .*\nOne-time reminder/);
  await send("Cancel");
  assert.match((await send("Remind me to watch the match"))!.body, /What time/);
  const followUp = await send("Tuesday at 8pm");
  assert.equal(followUp?.body, weekday!.body);
  await send("Cancel");
  const review = await send(water);
  assert.deepEqual(review?.choices?.map(c => c.title), ["Confirm reminder", "Change time", "Cancel"]);
  assert.match(review!.body, /10:02/);
  const confirm = review!.choices![0].id;
  await send(undefined, confirm, "other");
  await send(undefined, review!.choices![1].id);
  await send(undefined, confirm);
  assert.deepEqual(await db.query("SELECT id FROM neo_tasks"), []);
  assert.equal(await taskConversationIntent(db, { ...actor, text: "in 5 minutes" }), true);
  const changed = await send("in 5 minutes");
  assert.match(changed!.body, /10:05/);
  assert.notEqual(await granted(), true);
  const tap = changed!.choices![0].id;
  assert.match((await send(undefined, tap))!.body, /saved/i);
  assert.equal(await granted(), true);
  await send(undefined, tap);
  assert.equal((await db.query("SELECT id FROM neo_tasks")).length, 1);
  assert.match((await send("Show my reminders"))!.body, /drink water/i);
  const pending = await send(water);
  const eventId = randomUUID();
  for (const stop of [false, true]) {
    const { event } = await receiveInboxEvent(db, {
      provider: "mock", eventType: "whatsapp_message", providerEventId: route.routeId + ":" + (stop ? randomUUID() : eventId),
      conversationKey: "whatsapp:" + phone, occurredAt: now, payload: { body: stop ? "stop task updates" : "Confirm reminder" },
    });
    if (stop) await recordNotificationIngress(db, event, { phone, routeId: route.routeId, routeBinding: "test",
      command: { kind: "stop_purpose", purpose: "task_updates" } });
  }
  const late = await db.transaction(tx => taskConversation(tx, { ...actor, eventId, choiceId: pending!.choices![0].id }));
  assert.match(late!.body, /notifications are stopped/i);
  assert.equal(await granted(), false);
  const beforeStop = await send(water);
  await setNotificationPreferences(db, "owner", { optedOut: true });
  assert.match((await send(undefined, beforeStop!.choices![0].id))!.body, /notifications are stopped/i);
  assert.equal((await getNotificationPreferences(db, "owner")).optedOut, true);
  assert.equal(await granted(), false);
});

test("monthly clarification, typed controls, private activity, STOP and stale due taps", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const phone = "+2348019600002";
  await insertFixtureUser(db, "ada", phone);
  await db.execute("INSERT INTO neo_notification_preferences(participant_id, timezone, opted_out) VALUES ('ada','Africa/Accra',true)");
  const route = { ...alertRoute, domain: "commerce" as const };
  const actor = { tenantId: route.tenantId, routeId: route.routeId, userId: "ada", context: canonicalEntryFromVerifiedRoute(route, phone)!, now };
  const send = (text?: string, choiceId?: string, at = now) => db.transaction(tx =>
    taskConversation(tx, { ...actor, eventId: randomUUID(), text, choiceId, now: at }));
  const reply = await send("Remind me on the 28th of every month to pay my rent.");
  assert.match(reply!.body, /what time/i);
  const ready = await send("9 am");
  assert.match(ready!.body, /2027-01-28 at 09:00 \(Africa\/Accra\)/);
  assert.match(ready!.body, /monthly/i);
  await send("Change time");
  const changed = await send("at 10 am");
  assert.match(changed!.body, /2027-01-28 at 10:00/);
  assert.match(changed!.body, /monthly/i);
  assert.match((await send("Confirm reminder"))!.body, /notifications are stopped/i);
  const reminders = () => db.transaction(tx => listReminders(tx, actor));
  const [r] = await reminders();
  assert.equal(r.repeat, "monthly");
  const late = await send(undefined, "rt:due:reschedule:" + r.id + ":" + r.version, r.nextDueAt!);
  assert.equal(late?.outcome, "expired");
  const event = { eventId: randomUUID(), providerMessageId: randomUUID(), messageType: "text" as const, rawPayload: {},
    fromPhoneNumber: phone, channelRoute: route, body: "What are you currently doing for me?" };
  const summary = (enabled: boolean) => db.transaction(tx => activityReply(tx, event, "ada", now, enabled));
  assert.doesNotMatch(await summary(false), /pay my rent/);
  assert.match(await summary(true), /pay my rent/);
  const choose = async () => {
    const list = await send("Show my reminders");
    return send(undefined, list!.choices![0].id);
  };
  await choose();
  await send("Reschedule");
  const moved = await send("at 11 am");
  assert.match(moved!.body, /2027-01-28 at 11:00/);
  assert.match(moved!.body, /monthly/i);
  await send("Confirm reminder");
  assert.equal((await reminders())[0].repeat, "monthly");
  await choose();
  await send("Pause reminder");
  assert.equal((await reminders())[0].state, "paused");
  const paused = await choose();
  assert.ok(paused!.choices!.every(option => !/snooze/i.test(option.title)));
  assert.match((await send("Resume reminder"))!.body, /notifications are stopped/i);
  assert.notEqual((await getNotificationPermission(db, "ada", "purpose", "task_updates"))?.granted, true);
  assert.equal((await reminders())[0].state, "scheduled");
  await send(undefined, "rt:due:done:" + r.id + ":" + r.version);
  assert.equal((await reminders())[0].state, "scheduled");
  await choose();
  await send("Cancel reminder");
  assert.equal((await reminders())[0].state, "cancelled");
  const expired = await send(water);
  await send(undefined, expired!.choices![0].id, "2026-12-31T09:02:22.000Z");
  assert.equal((await reminders()).length, 1);
});

test("review and consent check the exact due time again after edits and fail closed", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const phone = "+2348019600003";
  await insertFixtureUser(db, "jane", phone);
  const route = { tenantId: "neo", routeId: "chat", domain: "commerce" };
  const times: string[] = [];
  const actor = { ...route, context: canonicalEntryFromVerifiedRoute(route, phone)!, userId: "jane", now,
    deliveryAvailableAt: async (at: string) => {
      times.push(at);
      if (times.length === 3) throw new Error("permission check unavailable");
      return at.startsWith("2026-12-31");
    } };
  const send = (text: string) => db.transaction(tx => taskConversation(tx, { ...actor, text, eventId: randomUUID() }));
  const first = await send("Remind me in 2 days to drink water");
  assert.match(first!.body, /delivery is unavailable/i);
  await send("Change time");
  const edit = await send("in 5 minutes");
  assert.doesNotMatch(edit!.body, /unavailable/);
  const saved = await send("Confirm reminder");
  assert.match(saved!.body, /delivery is unavailable/i);
  assert.deepEqual(times, ["2027-01-02T09:00:21.000Z", "2026-12-31T09:05:21.000Z", "2026-12-31T09:05:21.000Z"]);
  assert.equal((await db.query("SELECT id FROM neo_tasks")).length, 1);
});
