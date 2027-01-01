import { activityReply } from "../../../whatsapp/neo-commerce/src/activity-turn";
import { alertRoute } from "./neo-demand-receipt-fixture";
import { neoTaskWakeOutbox, sweepNeoTaskWakes } from "../src/neo-core/task-wakes";
import { receiveInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { recordNotificationIngress, getNotificationPermission, getNotificationPreferences, setNotificationPreferences } from "../src/shared/notifications/preferences";
import { listReminders, pauseReminder, resumeReminder } from "../src/neo-core/reminders";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { canonicalEntryFromVerifiedRoute } from "../src/shared/identity";
import { insertFixtureUser } from "./canonical-participant-fixture";
import { reminderReviewCancel, taskConversation, taskConversationIntent } from "../../../whatsapp/neo-commerce/src/task-conversation";
import { reminderRequest } from "../../../whatsapp/neo-commerce/src/reminder-request";

const now = "2026-12-31T09:00:21.000Z";
const water = "Remind me in 2 minutes to drink water.";
test("relative times use receipt, local calendar dates and explicit repeat cadence", () => {
  const parse = (s: string) => reminderRequest(s, now, "Africa/Lagos");
  for (const text of ["on 2027-01-12 at 5pm to pay rent", "to pay rent on 2027-01-12 at 5pm"]) {
    assert.deepEqual(parse("Remind me " + text), { text: "pay rent", date: "2027-01-12", when: { kind: "once", at: "2027-01-12T16:00:00.000Z" } });
  }
  for (const text of ["in 2 minutes to call May", "to call May in 2 minutes"]) {
    assert.deepEqual(parse("Remind me " + text), { text: "call May", when: { kind: "once", at: "2026-12-31T09:02:21.000Z" } });
  }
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

test("a reminder turn names the reminders it resolved to, and a general request names none", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const phone = "+2348019700131";
    await insertFixtureUser(db, "owner", phone);
    const route = { ...alertRoute, tenantId: "neo" };
    const context = canonicalEntryFromVerifiedRoute(route, phone)!;
    const send = async (text?: string, choiceId?: string) => {
      const links = { on: [] as string[], made: [] as string[] };
      const reply = await db.transaction(tx => taskConversation(tx, { tenantId: route.tenantId, routeId: route.routeId, userId: "owner", context, now, eventId: randomUUID(), text, choiceId, links }));
      return { reply: reply!, ...links };
    };
    const question = (reply: { choices?: { id: string }[] }) => reply.choices![0]!.id.split(":")[1]!;
    const review = await send(water);
    assert.deepEqual([review.on, review.made], [[], [question(review.reply)]]);
    assert.deepEqual((await send("Show pending reminders")).on, review.made);
    const saved = await send(undefined, review.reply.choices![0]!.id);
    assert.deepEqual([saved.on, saved.made.length], [review.made, 1]);
    const [id] = saved.made;
    for (const text of ["Show my reminders", "Manage reminders", "Stop everything"]) assert.deepEqual((await send(text)).on, [], text);
    assert.deepEqual((await send("Pause my reminder")).on, [id], "the only one there is");
    const list = await send("Show my reminders");
    assert.deepEqual((await send(undefined, list.reply.choices![0]!.id)).on, [question(list.reply), id, id]);
    assert.deepEqual((await send("Change that reminder to five minutes")).on, [id]);
    const second = await send("Remind me in ten minutes to call Mum.");
    assert.deepEqual(second.on, [], "a new one is not about the one being changed");
    await send("Confirm reminder");
    assert.deepEqual((await send("Pause my reminder")).on, [], "two are saved, so nothing is resolved yet");
  } finally { await db.close(); }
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
  for (const message of ["Remind me to pay rent on 12 January at 5pm", "Remind me on January 12 at 5pm to pay rent",
    "Remind me to pay rent on the twelfth of January at 5pm", "Remind me on January the twelfth at 5pm to pay rent",
    "Remind me January twelfth at 5pm to pay rent", "Remind me to pay rent twelfth January at 5pm",
    "Remind me on 12/01 at 5pm to pay rent", "Remind me on the 12th at 5pm to pay rent"]) {
    const reply = await send(message);
    assert.match(reply!.body, /date/i);
    assert.equal(reply!.choices, undefined);
  }
  const withdrawn = await send("Remind me to call mum at 5pm. Never mind");
  assert.equal(withdrawn!.choices, undefined);
  assert.match(withdrawn!.body, /nothing was saved/i);
  assert.match((await send("Pending reminders"))!.body, /No reminder is waiting/);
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
  await send("Remind me to call mum at 5pm. Never mind");
  assert.equal((await send("Pending reminders"))!.body, review!.body);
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

test("Cancel closes a question about a reminder that has since changed, and its other choices stay out of date", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const phone = "+2348019600009";
  await insertFixtureUser(db, "bola", phone);
  const route = { ...alertRoute, domain: "commerce" as const };
  const actor = { tenantId: route.tenantId, routeId: route.routeId, userId: "bola", context: canonicalEntryFromVerifiedRoute(route, phone)!, now };
  const send = (text?: string, choiceId?: string) => db.transaction(tx =>
    taskConversation(tx, { ...actor, eventId: randomUUID(), text, choiceId }));
  const reminders = () => db.transaction(tx => listReminders(tx, actor));
  await send("Remind me tomorrow at 10am to pay my electricity bill.");
  await send("Confirm reminder");
  for (const close of ["typed", "tapped"]) {
    const list = await send("Show my reminders");
    await send(undefined, list!.choices![0].id);
    await send("Reschedule");
    const review = await send("tomorrow at 11am");
    // The reminder moves on while the question is open, as when it comes due.
    const [before] = await reminders();
    await db.transaction(tx => before.state === "paused"
      ? resumeReminder(tx, actor, { requestId: randomUUID(), reminderId: before.id, expectedVersion: before.version })
      : pauseReminder(tx, actor, { requestId: randomUUID(), reminderId: before.id, expectedVersion: before.version }));
    const [moved] = await reminders();
    assert.notEqual(moved.version, before.version);
    for (const other of ["Confirm reminder", "Change time"]) assert.equal((await send(other))?.outcome, "expired", other);
    const closed = close === "typed" ? await send("Cancel") : await send(undefined, review!.choices!.find(option => option.title === "Cancel")!.id);
    assert.match(closed!.body, /No reminder was changed/, close);
    assert.deepEqual(await reminders(), [moved]);
    assert.match((await send("Show pending reminders"))!.body, /No reminder is waiting/);
  }
});

test("a new time for a reminder that changed meanwhile says so instead of asking to confirm it", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const phone = "+2348019600010";
  await insertFixtureUser(db, "tolu", phone);
  const route = { ...alertRoute, domain: "commerce" as const };
  const actor = { tenantId: route.tenantId, routeId: route.routeId, userId: "tolu", context: canonicalEntryFromVerifiedRoute(route, phone)!, now };
  const send = (text?: string, choiceId?: string) => db.transaction(tx =>
    taskConversation(tx, { ...actor, eventId: randomUUID(), text, choiceId }));
  const reminders = () => db.transaction(tx => listReminders(tx, actor));
  const reschedule = async () => {
    const list = await send("Show my reminders");
    await send(undefined, list!.choices![0].id);
    await send("Reschedule");
  };
  await send("Remind me tomorrow at 10am to pay my electricity bill.");
  await send("Confirm reminder");
  await reschedule();
  // Paused elsewhere while Neo waits for the new time.
  const [before] = await reminders();
  await db.transaction(tx => pauseReminder(tx, actor, { requestId: randomUUID(), reminderId: before.id, expectedVersion: before.version }));
  const paused = await reminders();
  for (const time of ["tomorrow at 11am", "in 5 minutes"]) {
    const reply = await send(time);
    assert.equal(reply?.outcome, "expired", time);
    assert.match(reply!.body, /reminder changed after you opened it, so your new time was not saved/, time);
    assert.equal(reply!.choices, undefined, "nothing is offered to confirm");
  }
  assert.deepEqual(await reminders(), paused);
  assert.match((await send("Cancel"))!.body, /No reminder was changed/);
  // Choosing it again works on the current version.
  await reschedule();
  assert.match((await send("tomorrow at 11am"))!.body, /11:00/);
  assert.match((await send("Confirm reminder"))!.body, /Reminder saved/);
  assert.equal((await reminders())[0].version, paused[0].version + 1);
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

test("after activity, changing one saved reminder needs a fresh owner confirmation", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const phone = "+2348019600003";
  await insertFixtureUser(db, "ada", phone);
  const route = { ...alertRoute, domain: "commerce" as const };
  const actor = { tenantId: route.tenantId, routeId: route.routeId, userId: "ada", context: canonicalEntryFromVerifiedRoute(route, phone)!, now };
  const otherPhone = "+2348019600004";
  await insertFixtureUser(db, "bola", otherPhone);
  const other = { ...actor, userId: "bola", context: canonicalEntryFromVerifiedRoute(route, otherPhone)! };
  const send = (text?: string, choiceId?: string, sender = actor) => db.transaction(tx =>
    taskConversation(tx, { ...sender, eventId: randomUUID(), text, choiceId }));
  const reminders = () => db.transaction(tx => listReminders(tx, actor));
  const change = "Change that reminder to five minutes.";
  const first = await send("Remind me in two minutes to drink water.");
  const savedReply = await send(undefined, first!.choices![0].id);
  assert.match(savedReply!.body, /drink water · saved.*WhatsApp delivery is unavailable/s);
  const [original] = await reminders();
  assert.equal(original.nextDueAt, "2026-12-31T09:02:21.000Z");
  const overview = (body: string) => db.transaction(tx => activityReply(tx, {
    eventId: randomUUID(), providerMessageId: randomUUID(), messageType: "text", rawPayload: {},
    fromPhoneNumber: phone, channelRoute: route, body,
  }, "ada", now, true));
  assert.match(await overview("What are you currently doing for me?"), /drink water · scheduled/);
  const review = await send(change);
  assert.match(review!.body, /drink water.*10:05.*WhatsApp delivery is unavailable/s);
  const tap = review!.choices!.find(c => c.title === "Confirm reminder")!.id;
  assert.match((await send(change, undefined, other))!.body, /^No .*reminders/);
  assert.equal((await send(undefined, tap, other))?.outcome, "expired");
  assert.deepEqual(await db.transaction(tx => listReminders(tx, other)), []);
  assert.deepEqual(await reminders(), [original]);
  const saved = await send(undefined, tap);
  assert.match(saved!.body, /saved.*10:05.*WhatsApp delivery is unavailable/s);
  const moved = await reminders();
  assert.equal(moved.length, 1);
  assert.equal(moved[0].id, original.id);
  assert.equal(moved[0].nextDueAt, "2026-12-31T09:05:21.000Z");
  assert.match(await overview("Show me everything I’m tracking."), /drink water/);
  const draft = await send("Remind me in ten minutes to call Mum.");
  assert.match((await send(change))!.body, /review/i);
  assert.deepEqual(await send("Show pending reminders"), draft);
  assert.deepEqual(await reminders(), moved);
  await send("Confirm reminder");
  const both = await reminders();
  assert.equal(both.length, 2);
  const ambiguous = await send(change);
  assert.match(ambiguous!.body, /Choose a reminder/);
  assert.ok(ambiguous!.choices!.every(c => c.title.startsWith("Reminder ")));
  await send("Confirm reminder");
  assert.deepEqual(await reminders(), both);
});

test("a reminder list and a correction allow editing without accepting an older time", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const phone = "+2348019600005";
  await insertFixtureUser(db, "ada", phone);
  const route = { ...alertRoute, domain: "commerce" as const };
  const actor = { tenantId: route.tenantId, routeId: route.routeId, userId: "ada", context: canonicalEntryFromVerifiedRoute(route, phone)!, now };
  const send = (text?: string, choiceId?: string) => db.transaction(tx =>
    taskConversation(tx, { ...actor, eventId: randomUUID(), text, choiceId }));
  const reminders = () => db.transaction(tx => listReminders(tx, actor));
  await send(water);
  await send("Confirm reminder");
  const before = await reminders();
  await send("Show my reminders");
  const edit = await send("Change that reminder to five minutes.");
  assert.match(edit!.body, /drink water.*10:05/s);
  const correction = await send("Change that reminder to seven minutes.");
  assert.match(correction!.body, /drink water.*10:07/s);
  assert.equal((await send(undefined, edit!.choices![0].id))?.outcome, "expired");
  assert.deepEqual(await reminders(), before);
  await send(undefined, correction!.choices![0].id);
  assert.equal((await reminders())[0].nextDueAt, "2026-12-31T09:07:21.000Z");
});

test("fired history does not compete for an edit but paused and recurring reminders do", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const phone = "+2348019600006";
  await insertFixtureUser(db, "ada", phone);
  const route = { ...alertRoute, domain: "commerce" as const };
  const actor = { tenantId: route.tenantId, routeId: route.routeId, userId: "ada", context: canonicalEntryFromVerifiedRoute(route, phone)!, now };
  const send = (text: string) => db.transaction(tx => taskConversation(tx, { ...actor, eventId: randomUUID(), text }));
  const reminders = () => db.transaction(tx => listReminders(tx, actor));
  const change = "Change that reminder to five minutes.";
  await send("Remind me in one minute to call Mum.");
  await send("Confirm reminder");
  actor.now = "2026-12-31T09:01:21.000Z";
  await sweepNeoTaskWakes(db, actor.now);
  await runDurableWorkerOnce(db, {
    inbox: () => assert.fail(), outbox: () => assert.fail(), taskWakeOutbox: neoTaskWakeOutbox,
  }, { now: actor.now, clock: () => actor.now, workerId: "reminder-edit" });
  const [past] = await reminders();
  assert.equal(past.state, "sending");
  await send(water);
  await send("Confirm reminder");
  assert.match((await send(change))!.body, /drink water.*10:06/s);
  await send("Confirm reminder");
  assert.deepEqual((await reminders()).find(r => r.id === past.id), past);
  await send("Remind me daily at 11am to take a walk.");
  await send("Confirm reminder");
  const recurring = await send(change);
  assert.match(recurring!.body, /Choose a reminder/);
  assert.deepEqual(recurring!.choices!.map(c => c.description), ["drink water", "take a walk"]);
  await send("Reminder 2");
  await send("Pause reminder");
  assert.ok((await reminders()).some(r => r.state === "paused" && r.repeat === "daily"));
  assert.match((await send(change))!.body, /Choose a reminder/);
});

test("an interrupted reminder accepts only its current review cancellation", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const route = { tenantId: "neo", routeId: "chat", domain: "commerce" as const };
  const phone = "+2348019600001";
  await insertFixtureUser(db, "owner", phone);
  const actor = { ...route, userId: "owner", context: canonicalEntryFromVerifiedRoute(route, phone)!, now };
  const send = (text?: string, choiceId?: string) =>
    db.transaction(tx => taskConversation(tx, { ...actor, eventId: randomUUID(), text, choiceId }));
  await send(water);
  await send("Confirm reminder");
  const saved = await listReminders(db, actor);
  assert.equal(saved.length, 1);
  const review = await send("Remind me in ten minutes to call Mum.");
  assert.equal(await send("I want to sell my iPhone 13, 128GB, fairly used, for ₦350,000 around Tanke, Ilorin."), undefined);
  assert.deepEqual(await send("Show pending reminders"), review);
  assert.equal(await send("Cancel listing"), undefined);
  assert.equal(await reminderReviewCancel(db, actor), review!.choices!.find(c => c.title === "Cancel")!.id);
  for (const change of [{ userId: "other" }, { tenantId: "other" }, { routeId: "other" }, { now: "2026-12-31T09:15:21.000Z" }]) {
    assert.equal(await reminderReviewCancel(db, { ...actor, ...change }), undefined);
  }
  assert.equal((await send("Cancel review"))?.outcome, "cancelled");
  assert.equal(await send("Cancel review"), undefined);
  assert.equal(await reminderReviewCancel(db, actor), undefined);
  const next = await send("Remind me in five minutes to call Dad.");
  for (const old of review!.choices!) {
    assert.equal((await send("Cancel review", old.id))?.outcome, "expired");
    assert.deepEqual(await send("Show pending reminders"), next);
  }
  const cancel = await reminderReviewCancel(db, actor);
  assert.ok(cancel);
  assert.equal((await send(undefined, cancel))?.outcome, "cancelled");
  assert.equal((await send(undefined, cancel))?.outcome, "expired");
  await send("Show my reminders");
  assert.equal(await reminderReviewCancel(db, actor), undefined);
  assert.deepEqual(await listReminders(db, actor), saved);
});

test("two-minute reminders need one current review and cannot be confirmed at the deadline", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const route = { tenantId: "neo", routeId: "chat", domain: "commerce" as const };
  const phone = "+2348019600001";
  await insertFixtureUser(db, "owner", phone);
  const actor = { ...route, userId: "owner", context: canonicalEntryFromVerifiedRoute(route, phone)!, now };
  const send = (text?: string, choiceId?: string, at = now) => db.transaction(tx =>
    taskConversation(tx, { ...actor, eventId: randomUUID(), now: at, text, choiceId, deliveryAvailableAt: async () => true }));
  const first = await send(water);
  const next = await send("Remind me in two minutes to call my mum.");
  assert.match(next!.body, /replaces your previous unsaved reminder/i);
  assert.match(next!.body, /call my mum.*10:02.*WhatsApp task updates/is);
  assert.equal((await send(undefined, first!.choices![0].id))?.outcome, "expired");
  assert.deepEqual(await send("Show pending reminders"), next);
  const late = await send(undefined, next!.choices![0].id, "2026-12-31T09:02:21.000Z");
  assert.match(late!.body, /time has passed.*what time/is);
  assert.equal((await listReminders(db, actor)).length, 0);
  assert.notEqual((await getNotificationPermission(db, "owner", "purpose", "task_updates"))?.granted, true);
  const changed = await send("in two minutes", undefined, "2026-12-31T09:02:22.000Z");
  const saved = await send(undefined, changed!.choices![0].id, "2026-12-31T09:02:30.000Z");
  assert.equal(saved!.body, "Reminder saved for today at 10:04 (Africa/Lagos).");
  assert.deepEqual((await listReminders(db, actor)).map(r => r.nextDueAt), ["2026-12-31T09:04:22.000Z"]);
});
