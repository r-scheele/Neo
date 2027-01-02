import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { composeReminderDelivery } from "../src/entry/reminder-delivery";
import { cancelReminder, createReminder, listReminders, pauseReminder, type ReminderActor } from "../src/neo-core/reminders";
import { transitionNeoTask } from "../src/neo-core/tasks";
import { neoTaskWakeOutbox, sweepNeoTaskWakes } from "../src/neo-core/task-wakes";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { receiveInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { dispatchNotification, type NotificationRuntime } from "../src/shared/notifications/dispatch";
import { notificationRouteBinding, recordNotificationIngress, setNotificationPause, setNotificationPreferences } from "../src/shared/notifications/preferences";
import { grantReminderPermission } from "../src/shared/notifications/reminders";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";

const phone = "+2348019700021";
const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-reminder", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019700001", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

/** A reminder confirmed three minutes ago and due one minute ago, on real clocks. */
async function withDue(check: (db: AppDatabase, sends: WhatsAppOutboundMessage[], actor: () => ReminderActor,
  tick: () => Promise<void>, runtime: NotificationRuntime, userId: string) => Promise<void>, failure?: Error) {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    const context = canonicalEntryFromVerifiedRoute(route, phone)!;
    const userId = (await resolveCanonicalParticipant(db, context))!.userId;
    const sends: WhatsAppOutboundMessage[] = [];
    const provider = { name: "mock", async sendMessage(message: WhatsAppOutboundMessage) {
      sends.push(message);
      if (failure) throw failure;
      return { providerMessageId: `wamid.${randomUUID()}` };
    } } as unknown as WhatsAppProvider;
    const delivery = composeReminderDelivery(db, { APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: true } as RuntimeEnv,
      new Map([[route.routeId, route]]), new Map([[route.routeId, provider]]), new Map(),
      { routeId: route.routeId })!;
    const actor = () => ({ context, routeId: route.routeId, now: minutes(0) });
    await db.execute(
      `INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1, $2, $3, $4)`,
      [userId, route.routeId, notificationRouteBinding(route), minutes(-3)]);
    await db.transaction(async (tx) => {
      await createReminder(tx, { ...actor(), now: minutes(-3) },
        { requestId: "confirm-1", text: "Drink water", when: { kind: "once", at: minutes(-1) } });
      assert.equal(await grantReminderPermission(tx, userId, { routeId: route.routeId, eventId: "confirm-1" }), true);
    });
    await check(db, sends, actor, async () => {
      for (let i = 0; i < 4; i += 1) {
        await runDurableWorkerOnce(db, {
          inbox: () => ({}), taskWakeOutbox: neoTaskWakeOutbox, notificationsEnabled: delivery.scope,
          outbox: (command) => dispatchNotification(db, command, delivery.runtime),
        });
      }
    }, delivery.runtime, userId);
  } finally {
    await db.close();
  }
}

test("a confirmed reminder reaches the provider once, with buttons for its current version", () =>
  withDue(async (db, sends, actor, tick) => {
    await sweepNeoTaskWakes(db, minutes(0));
    await tick();
    await sweepNeoTaskWakes(db, minutes(0));
    await tick();
    assert.equal(sends.length, 1);
    const [saved] = await listReminders(db, actor());
    assert.equal(sends[0]!.body, "Reminder: Drink water");
    assert.equal((sends[0] as { interactive?: { buttons: { id: string }[] } }).interactive?.buttons[0]?.id,
      `rt:due:done:${saved!.id}:${saved!.version}`);
    assert.deepEqual([saved!.state, saved!.lastSend], ["sent", "sent"]);
  }));

test("a reminder cancelled after it was queued is not sent", () => withDue(async (db, sends, actor, tick) => {
  await sweepNeoTaskWakes(db, minutes(0));
  // Run the wake alone, so the notice is waiting and not yet dispatched.
  await runDurableWorkerOnce(db, { inbox: () => ({}), taskWakeOutbox: neoTaskWakeOutbox,
    outbox: () => assert.fail("Nothing should dispatch yet") });
  const [due] = await listReminders(db, actor());
  assert.equal(due!.lastSend, "sending");
  await cancelReminder(db, actor(), { reminderId: due!.id, expectedVersion: due!.version, requestId: "cancel-1" });
  await tick();
  assert.equal(sends.length, 0);
}));

test("a provider timeout reads as unconfirmed delivery and is not sent again", () => withDue(async (db, sends, actor, tick) => {
  await sweepNeoTaskWakes(db, minutes(0));
  await tick();
  await tick();
  assert.equal(sends.length, 1);
  const [saved] = await listReminders(db, actor());
  assert.deepEqual([saved!.state, saved!.lastSend], ["unconfirmed", "unconfirmed"]);
}, new Error("Synthetic provider timeout")));

type Due = { db: AppDatabase; userId: string; actor: () => ReminderActor; id: string; version: number };

/** Commits `change` on a connection of its own during the last rate read, after the attempt was reserved. */
function duringRateRead(runtime: NotificationRuntime, change: () => Promise<unknown>) {
  const arrive = AsyncResource.bind(change);
  const read = runtime.sendStillFree!;
  let arrived = false;
  runtime.sendStillFree = async (db, intents, at) => {
    const free = await read(db, intents, at);
    if (!arrived) {
      arrived = true;
      await arrive();
    }
    return free;
  };
  return () => arrived;
}

const hourAhead = () => minutes(60);
const changes: [string, (due: Due) => Promise<unknown>, { state: string; reason: string }][] = [
  ["a cancellation", ({ db, actor, id, version }) => cancelReminder(db, actor(), { reminderId: id, expectedVersion: version, requestId: "cancel-read" }),
    { state: "suppressed", reason: "superseded" }],
  ["pausing the reminder", ({ db, actor, id, version }) => pauseReminder(db, actor(), { reminderId: id, expectedVersion: version, requestId: "pause-read" }),
    { state: "suppressed", reason: "superseded" }],
  ["pausing task updates", ({ db, userId }) => setNotificationPause(db, userId, { purpose: "task_updates" }, hourAhead()),
    { state: "deferred", reason: "paused" }],
  ["pausing this task", ({ db, userId, id }) => setNotificationPause(db, userId, { taskId: id }, hourAhead()),
    { state: "deferred", reason: "paused" }],
  ["the task itself being paused", async ({ db, actor, id }) => {
    const { context, now } = actor();
    const task = await db.queryOne<{ version: number }>("SELECT state_version AS version FROM neo_tasks WHERE id = $1", [id]);
    // Paused as a task, not as a reminder: nothing cancels its waiting notice.
    await transitionNeoTask(db, { kind: "participant", context }, { taskId: id, requestId: "task-pause-read",
      expectedVersion: task!.version, action: { operation: "pause" } }, now);
  },
    { state: "deferred", reason: "task_paused" }],
  ["pausing everything", ({ db, userId }) => setNotificationPreferences(db, userId, { pausedUntil: hourAhead() }),
    { state: "deferred", reason: "paused" }],
];
for (const [name, change, expected] of changes) {
  test(`${name} committed during the last rate read stops the send`, () => withDue(async (db, sends, actor, tick, runtime, userId) => {
    await sweepNeoTaskWakes(db, minutes(0));
    let due: Due | undefined;
    const arrived = duringRateRead(runtime, async () => {
      await change(due!);
    });
    const [saved] = await listReminders(db, actor());
    due = { db, userId, actor, id: saved!.id, version: saved!.version };
    await tick();
    await tick();
    assert.equal(arrived(), true);
    assert.equal(sends.length, 0);
    assert.deepEqual(await db.query("SELECT state, reason_code AS reason FROM neo_notification_deliveries"), [expected]);
  }));
}

test("an ordinary message during the last rate read delays the reminder once, then it is sent once", () =>
  withDue(async (db, sends, actor, tick, runtime) => {
    await sweepNeoTaskWakes(db, minutes(0));
    const arrived = duringRateRead(runtime, () => db.transaction(async (tx) => {
      const { event } = await receiveInboxEvent(tx, {
        provider: "mock", eventType: "whatsapp_message", providerEventId: `${route.routeId}:${randomUUID()}`,
        conversationKey: `whatsapp:${phone}`, occurredAt: minutes(0), payload: { body: "thanks" },
      });
      await recordNotificationIngress(tx, event, { phone, routeId: route.routeId,
        routeBinding: notificationRouteBinding(route), occurredAt: event.createdAt });
    }));
    await tick();
    await tick();
    assert.equal(arrived(), true);
    assert.equal(sends.length, 1);
    assert.deepEqual(await db.query("SELECT state FROM neo_notification_attempts ORDER BY started_at"),
      [{ state: "rejected" }, { state: "accepted" }]);
  }));
