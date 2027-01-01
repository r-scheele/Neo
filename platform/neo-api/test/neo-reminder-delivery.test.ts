import type { NotificationAdapter, NotificationRuntime } from "../src/shared/notifications/dispatch";
import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { composeReminderDelivery, type ReminderDeliveryPermission } from "../src/entry/reminder-delivery";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { ProviderResponseError, receiveInboxEvent, replayOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import type { NotificationIntent } from "../src/shared/notifications/contract";
import { dispatchNotification } from "../src/shared/notifications/dispatch";
import {
  applyNotificationCommand, getNotificationPermission, notificationRouteBinding, parseNotificationCommand, setNotificationPurposeConsent, recordNotificationIngress,
  setNotificationPause, setNotificationPreferences, syncNotificationInbox,
} from "../src/shared/notifications/preferences";
import { cancelReminderNotifications, grantReminderPermission, reminderDeliveryStatus } from "../src/shared/notifications/reminders";
import { ownerTestDecision } from "../src/shared/notifications/owner-test";
import { eraseParticipantNotifications, publishNotificationIntent } from "../src/shared/notifications/store";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../src/shared/notifications/templates";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createCertifiedWhatsAppProvider } from "../src/shared/provider-certification";
import { commerceWhatsAppAccessPolicy, homesClosedBetaPolicy, registrationStagingPolicy, type ClosedBetaPolicy } from "../src/shared/closed-beta";
import { erasePersonalNeoTasks } from "../src/neo-core/task-privacy";
import { neoTaskWakeOutbox, sweepNeoTaskWakes } from "../src/neo-core/task-wakes";
import { enqueueOutboxCommand } from "../src/shared/durable-queue";
import { taskConversation } from "../../../whatsapp/neo-commerce/src/task-conversation";
import type { ReminderLinks, WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";

const hour = 3_600_000;
const phone = "+2348019700011";
const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-reminder", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019700001", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function withDb(action: (f: Fixture) => Promise<void>, options: Partial<Options> = {}) {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    await action(await fixture(db, options));
  } finally {
    await db.close();
  }
}

type Options = { env: Partial<RuntimeEnv>; permission: ReminderDeliveryPermission; providerName: string };

async function fixture(db: AppDatabase, options: Partial<Options>) {
  const participantId = (await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute(route, phone)!))!.userId;
  const sends: WhatsAppOutboundMessage[] = [];
  let fail: Error | undefined;
  const provider = {
    name: options.providerName ?? "mock",
    async sendMessage(message: WhatsAppOutboundMessage) {
      sends.push(message);
      if (fail) throw fail;
      return { providerMessageId: `wamid.${randomUUID()}` };
    },
  } as unknown as WhatsAppProvider;
  const env = { APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: true, ...options.env } as RuntimeEnv;
  const delivery = composeReminderDelivery(db, env, new Map([[route.routeId, route]]), new Map([[route.routeId, provider]]),
    options.permission ?? { routeId: route.routeId });
  const inbound = (at = new Date().toISOString()) => db.execute(
    `INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (participant_id, route_id, route_binding) DO UPDATE SET last_inbound_at = EXCLUDED.last_inbound_at`,
    [participantId, route.routeId, notificationRouteBinding(route), at]);
  const publish = (overrides: Partial<Record<string, unknown>> = {}) => {
    const reminderId = (overrides.reminderId as string) ?? randomUUID();
    const occurrenceId = (overrides.occurrenceId as string) ?? randomUUID();
    const intent = {
      version: 1, eventType: "reminder", data: { text: "Drink water", version: 2 }, participantId, routeId: route.routeId,
      purpose: "task_updates", priority: "action_required", sensitivity: "private", delivery: { mode: "immediate" }, language: "en",
      cost: (overrides.cost as NotificationIntent["cost"]) ?? { estimatedMinor: null, currency: "NGN" }, deduplicationKey: `reminder:${occurrenceId}`,
      supersedeKey: `reminder:${reminderId}`, correlationId: randomUUID(), expiresAt: new Date(Date.now() + 12 * hour).toISOString(),
    } as NotificationIntent;
    return publishNotificationIntent(db, intent).then(() => ({ reminderId, occurrenceId }));
  };
  const tick = (now?: string) => runDurableWorkerOnce(db, {
    inbox: () => ({}), notificationsEnabled: delivery!.scope,
    outbox: (command) => dispatchNotification(db, command, delivery!.runtime),
  }, { now });
  const turn = () => ({ routeId: route.routeId, eventId: randomUUID() });
  /** A message as the webhook stores it: the inbox event and, in the same transaction, its notification facts. */
  const receive = async (body: string) => {
    const eventId = randomUUID();
    await db.transaction(async (tx) => {
      const { event } = await receiveInboxEvent(tx, {
        provider: "mock", eventType: "whatsapp_message", providerEventId: `${route.routeId}:${eventId}`,
        conversationKey: `whatsapp:${phone}`, occurredAt: new Date().toISOString(), payload: { body },
      });
      await recordNotificationIngress(tx, event, { phone, routeId: route.routeId, routeBinding: notificationRouteBinding(route),
        occurredAt: event.createdAt, command: parseNotificationCommand(body) as never });
    });
    return { routeId: route.routeId, eventId };
  };
  const drain = () => db.transaction((tx) => syncNotificationInbox(tx, participantId, phone));
  const granted = async () => (await getNotificationPermission(db, participantId, "purpose", "task_updates"))?.granted === true;
  const status = (occurrenceId: string) => reminderDeliveryStatus(db, { participantId, occurrenceId });
  const available = (dueAt?: string) => delivery!.available(route, phone, dueAt);
  return { db, participantId, sends, delivery, inbound, publish, tick, status, available, turn, receive, drain, granted,
    fail(error: Error) { fail = error; } };
}

test("a confirmed reminder is sent once inside the window with its own words and three buttons, even in quiet hours", () => withDb(async (f) => {
  // Quiet all day and a used-up daily cap: a reminder asked for at this time still goes.
  await setNotificationPreferences(f.db, f.participantId, { quietFrom: 0, quietTo: 1439, dailyCap: 0, deliveryPreference: "on_demand" });
  await f.db.transaction((tx) => grantReminderPermission(tx, f.participantId, f.turn()));
  await f.inbound();
  const { reminderId, occurrenceId } = await f.publish();
  assert.equal((await f.status(occurrenceId))?.state, "queued");
  await f.publish({ reminderId, occurrenceId }).catch(() => undefined);
  await f.tick();
  await f.tick();
  assert.equal(f.sends.length, 1);
  const [message] = f.sends;
  assert.equal(message!.messageType, "interactive");
  assert.equal(message!.body, "Reminder: Drink water");
  assert.deepEqual(message!.interactive, { type: "button", body: "Reminder: Drink water", buttons: [
    { id: `rt:due:done:${reminderId}:2`, title: "Done" },
    { id: `rt:due:snooze:${reminderId}:2`, title: "Snooze 15 mins" },
    { id: `rt:due:reschedule:${reminderId}:2`, title: "Reschedule" },
  ] });
  assert.equal((await f.status(occurrenceId))?.state, "accepted");
}));

test("nothing is sent without permission, after STOP, while paused, or once the reminder is cancelled", () => withDb(async (f) => {
  await f.inbound();
  const unasked = await f.publish();
  await f.tick();
  assert.deepEqual(await f.status(unasked.occurrenceId), { state: "suppressed", reasonCode: "consent_required" });

  await grantReminderPermission(f.db, f.participantId, f.turn());
  const cancelled = await f.publish();
  await cancelReminderNotifications(f.db, f.participantId, cancelled.reminderId);
  await f.tick();
  assert.equal((await f.status(cancelled.occurrenceId))?.state, "suppressed");

  await setNotificationPause(f.db, f.participantId, { purpose: "task_updates" }, new Date(Date.now() + hour).toISOString());
  const paused = await f.publish();
  await f.tick();
  assert.deepEqual(await f.status(paused.occurrenceId), { state: "deferred", reasonCode: "paused" });

  await applyNotificationCommand(f.db, f.participantId, { kind: "stop_all" }, new Date().toISOString());
  const stopped = await f.publish();
  await f.tick();
  assert.equal((await f.status(stopped.occurrenceId))?.state, "suppressed");
  assert.equal(await grantReminderPermission(f.db, f.participantId, f.turn()), false);
  assert.equal((await getNotificationPermission(f.db, f.participantId, "purpose", "task_updates"))?.granted, false);
  assert.equal(f.sends.length, 0);
}));

test("outside the 24 hour window a reminder is held, not sent as free text", () => withDb(async (f) => {
  await grantReminderPermission(f.db, f.participantId, f.turn());
  await f.inbound(new Date(Date.now() - 25 * hour).toISOString());
  const { occurrenceId } = await f.publish();
  await f.tick();
  assert.deepEqual(await f.status(occurrenceId), { state: "held", reasonCode: "template_unavailable" });
  assert.equal(f.sends.length, 0);
}));

test("past the window only an approved template goes, and it carries none of the reminder's words", () => withDb(async (f) => {
  const scope = { provider: "meta", accountId: route.accountId, environment: "test" };
  const definition = {
    name: "neo_reminder_due", language: "en", version: 1, purpose: "task_updates" as const, category: "utility" as const,
    eventTypes: ["reminder" as const], variables: [], quickReplies: [{ index: 0, choiceKey: "done" }, { index: 1, choiceKey: "snooze" }],
  };
  await assert.rejects(proposeNotificationTemplate(f.db, scope,
    { ...definition, variables: [{ field: "count", maxLength: 8, sensitivity: "public" }] }), /Invalid notification template/);
  await proposeNotificationTemplate(f.db, scope, definition);
  await saveNotificationTemplateSnapshot(f.db, scope, [{ name: definition.name, language: "en", version: 1, status: "approved",
    category: "utility", bodyVariableCount: 0, quickReplyIndices: [0, 1] }], new Date().toISOString());
  await grantReminderPermission(f.db, f.participantId, f.turn());
  await f.inbound(new Date(Date.now() - 25 * hour).toISOString());
  const { reminderId, occurrenceId } = await f.publish();
  await f.tick();
  assert.equal((await f.status(occurrenceId))?.state, "accepted");
  const [message] = f.sends;
  assert.equal(message!.messageType, "template");
  assert.equal(JSON.stringify(message).includes("Drink water"), false);
  assert.deepEqual(message!.template!.components!.map((part) => (part.parameters as { payload: string }[])[0]!.payload),
    [`rt:due:done:${reminderId}:2`, `rt:due:snooze:${reminderId}:2`]);
}));

test("the reminder exemption lets no other private notice out of the window, even with an approved template", () => withDb(async (f) => {
  // Exercise the privacy rule regardless of the hour when this test runs.
  await setNotificationPreferences(f.db, f.participantId, { quietFrom: 0, quietTo: 0 });
  const scope = { provider: "meta", accountId: route.accountId, environment: "test" };
  const definition = {
    name: "neo_task_update", language: "en", version: 1, purpose: "task_updates" as const, category: "utility" as const,
    eventTypes: ["task_progress" as const], variables: [{ field: "count" as const, maxLength: 6, sensitivity: "public" as const }],
    quickReplies: [],
  };
  await proposeNotificationTemplate(f.db, scope, definition);
  await saveNotificationTemplateSnapshot(f.db, scope, [{ name: definition.name, language: "en", version: 1, status: "approved",
    category: "utility", bodyVariableCount: 1, quickReplyIndices: [] }], new Date().toISOString());
  await grantReminderPermission(f.db, f.participantId, f.turn());
  await f.inbound(new Date(Date.now() - 25 * hour).toISOString());
  const { id } = await publishNotificationIntent(f.db, {
    version: 1, eventType: "task_progress", data: { phase: "completed", count: 7 }, participantId: f.participantId,
    routeId: route.routeId, purpose: "task_updates", priority: "action_required", sensitivity: "private",
    delivery: { mode: "immediate" }, language: "en", cost: { estimatedMinor: 0, currency: "NGN" },
    deduplicationKey: "task:private", correlationId: randomUUID(), expiresAt: new Date(Date.now() + hour).toISOString(),
  } as NotificationIntent);
  await runDurableWorkerOnce(f.db, {
    inbox: () => ({}), notificationsEnabled: true,
    outbox: (command) => dispatchNotification(f.db, command, { ...f.delivery!.runtime, hasBudget: async () => true }),
  });
  assert.equal(f.sends.length, 0);
  assert.deepEqual(await f.db.queryOne(
    `SELECT delivery.state, delivery.reason_code AS reason FROM neo_notification_intents intent
     JOIN neo_notification_deliveries delivery ON delivery.id = intent.delivery_id WHERE intent.id = $1`, [id],
  ), { state: "held", reason: "private_outside_window" });
}));

test("a provider timeout is reported unknown and never resent", () => withDb(async (f) => {
  await grantReminderPermission(f.db, f.participantId, f.turn());
  await f.inbound();
  f.fail(new Error("socket timeout"));
  const { occurrenceId } = await f.publish();
  await f.tick();
  await f.tick();
  assert.equal((await f.status(occurrenceId))?.state, "unknown");
  assert.equal(f.sends.length, 1);
}));

test("only reminder shaped notices are accepted", () => withDb(async (f) => {
  const base = {
    version: 1, eventType: "reminder", data: { text: "Drink water", version: 1 }, participantId: f.participantId,
    routeId: route.routeId, purpose: "task_updates", priority: "action_required", sensitivity: "private",
    delivery: { mode: "immediate" }, language: "en", cost: { estimatedMinor: null, currency: "NGN" },
    deduplicationKey: "reminder:a", supersedeKey: "reminder:b", correlationId: "c",
    expiresAt: new Date(Date.now() + hour).toISOString(),
  };
  for (const change of [
    { data: { text: "", version: 1 } }, { data: { text: "x".repeat(241), version: 1 } }, { data: { text: "a\nb", version: 1 } },
    { data: { text: "ok", version: 0 } }, { data: { text: "ok" } }, { purpose: "item_match_alerts" }, { sensitivity: "public" },
    { delivery: { mode: "daily_digest" } }, { supersedeKey: undefined }, { supersedeKey: "other:b" },
  ]) {
    await assert.rejects(publishNotificationIntent(f.db, { ...base, ...change } as NotificationIntent), /Invalid notification/, JSON.stringify(change));
  }
}));

test("availability is off unless this person, this route and the due time can be served", () => withDb(async (f) => {
  assert.equal(await f.available(), true);
  assert.equal(await f.available(new Date(Date.now() + hour).toISOString()), true);
  assert.equal(await f.available(new Date(Date.now() + 25 * hour).toISOString()), false);
  assert.equal(await f.available("tomorrow"), false);
  assert.equal(await f.db.transaction((tx) => f.delivery!.available(route, phone, undefined, tx)), true);
  // No tester list (#1012): a number still without an account can be offered a reminder; sending needs one.
  assert.equal(await f.delivery!.available(route, "+2348019700099"), true);
  assert.equal(await f.delivery!.available({ ...route, addressId: "other" }, phone), false);
  await applyNotificationCommand(f.db, f.participantId, { kind: "stop_all" }, new Date().toISOString());
  assert.equal(await f.available(), false);
}));

test("staging composes its one reminder only for the named number, on its own open sender, with a worker", () => withDb(async (f) => {
  const { env, staging } = stagingSetup();
  const compose = (recipient: string | undefined, overrides: Partial<RuntimeEnv> = {}) => composeReminderDelivery(f.db, { ...env, ...overrides },
    new Map([[route.routeId, staging]]), new Map([[route.routeId, { name: "meta" } as WhatsAppProvider]]), { routeId: route.routeId, recipient });
  const composed = compose(phone)!;
  assert.deepEqual(composed.scope, { routeId: route.routeId, reminders: true, items: false });
  // Paid templates are never chosen for a staging reminder.
  assert.equal(composed.runtime.sessionOnly?.({ eventType: "reminder" } as NotificationIntent), true);
  assert.equal(compose(undefined), undefined, "nobody named, no reminder");
  assert.equal(compose("+2348019700099"), undefined, "not the configured number");
  for (const overrides of [{ STAGING_REMINDER_SENDS: undefined }, { STAGING_OPEN_ACCESS_ENABLED: false }, { NEO_TASK_WAKE_PRODUCTION_ENABLED: false },
    { NEO_TASK_WAKE_PRODUCTION_ENABLED: undefined }, { MOCK_WHATSAPP_PROVIDER: true }, { APP_ENV: "production" as const },
    { META_WHATSAPP_PHONE_NUMBER_ID: "other" }, { META_WHATSAPP_BUSINESS_ACCOUNT_ID: "other" },
    { PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: [route.addressId] }, { NEO_WHATSAPP_ACCOUNT_TIMEZONE: undefined }]) {
    assert.equal(compose(phone, overrides), undefined, JSON.stringify(overrides));
  }
}));

for (const stop of ["STOP", "stop task updates"]) {
  test(`${stop} committed just before the reminder attempt prevents transport`, () => withDb(async (f) => {
    await grantReminderPermission(f.db, f.participantId, f.turn());
    await f.inbound();
    const { occurrenceId } = await f.publish();
    const receiveStop = AsyncResource.bind(() => f.receive(stop));
    const execute = f.db.execute.bind(f.db);
    let received = false;
    f.db.execute = async (sql, params) => {
      if (!received && sql.includes("INSERT INTO neo_notification_attempts")) {
        received = true;
        await receiveStop();
      }
      return execute(sql, params);
    };
    await f.tick();
    assert.equal(received, true);
    assert.equal(f.sends.length, 0);
    assert.deepEqual(await f.status(occurrenceId), { state: "deferred", reasonCode: "inbox_pending" });
    const later = new Date(Date.now() + 2000).toISOString();
    await f.tick(later); // process the new inbox event
    await f.tick(later); // retry the deferred notice
    assert.equal((await f.status(occurrenceId))?.state, "suppressed");
    assert.equal(f.sends.length, 0);
  }));

  test(`${stop} committed between the receipt check and the grant wins`, () => withDb(async (f) => {
    const confirm = await f.receive("Confirm reminder");
    // The webhook uses a separate transaction, outside the confirmation's async context.
    const receiveStop = AsyncResource.bind(() => f.receive(stop));
    const read = f.db.queryOne.bind(f.db);
    let received = false;
    f.db.queryOne = async <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
      const result = await read<T>(sql, params);
      if (!received && sql.includes("permission.stopped_receipt_order > event.receipt_order")) {
        received = true;
        await receiveStop();
      }
      return result;
    };
    await grantReminderPermission(f.db, f.participantId, confirm);
    assert.equal(received, true);
    await f.drain();
    assert.equal(await f.granted(), false);
  }));

  test(`${stop} received after the confirmation wins, whether or not it was applied first`, () => withDb(async (f) => {
    assert.ok(parseNotificationCommand(stop), stop);
    for (const applied of [false, true]) {
      const confirm = await f.receive("Confirm reminder");
      await f.receive(stop);
      if (applied) await f.drain();
      assert.equal(await grantReminderPermission(f.db, f.participantId, confirm), false, `applied=${applied}`);
      assert.equal(await f.granted(), false);
      await f.receive("START NOTIFICATIONS");
      // Starting again afterwards does not revive the older confirmation.
      assert.equal(await grantReminderPermission(f.db, f.participantId, confirm), false);
      assert.equal(await f.granted(), false);
    }
  }));
}

test("a confirmation given after an earlier stop of task updates grants them again", () => withDb(async (f) => {
  await f.receive("stop task updates");
  const confirm = await f.receive("Confirm reminder");
  assert.equal(await grantReminderPermission(f.db, f.participantId, confirm), true);
  assert.equal(await f.granted(), true);
}));

test("after a stop, a confirmation that names no stored turn cannot grant again", () => withDb(async (f) => {
  await f.receive("STOP");
  await f.receive("START NOTIFICATIONS");
  assert.equal(await grantReminderPermission(f.db, f.participantId, f.turn()), false);
  assert.equal(await f.granted(), false);
}));

test("a send is decided again when its permission lapses at the last moment", () => withDb(async (f) => {
  await grantReminderPermission(f.db, f.participantId, f.turn());
  await f.inbound();
  const { occurrenceId } = await f.publish();
  f.delivery!.runtime.stillAuthorised = () => false;
  await f.tick();
  assert.equal(f.sends.length, 0);
  assert.deepEqual(await f.status(occurrenceId), { state: "deferred", reasonCode: "policy_changed" });
}));

function stagingSetup(named = phone) {
  const staging = defineChannelRoute({ ...route, environment: "staging" });
  const env = {
    APP_ENV: "staging", APP_URL: "https://stage.example.test", MOCK_WHATSAPP_PROVIDER: false, NEO_TASK_WAKE_PRODUCTION_ENABLED: true,
    STAGING_OPEN_ACCESS_ENABLED: true, STAGING_REMINDER_SENDS: `1:${named}`, NEO_WHATSAPP_ACCOUNT_TIMEZONE: "Africa/Lagos",
    META_WHATSAPP_PHONE_NUMBER_ID: route.addressId, META_WHATSAPP_BUSINESS_ACCOUNT_ID: route.accountId,
  } as RuntimeEnv;
  return { staging, env };
}

type Staging = { certified?: boolean; named?: string; failure?: "timeout" | "429" | "400"; cents?: string | null; fx?: boolean };
const minutes = (count: number) => new Date(Date.now() + count * 60_000).toISOString();

/** The one staging reminder behind the real send guard. No certification is ever on record here. */
async function openStaging(f: Fixture, { certified = false, named = phone, failure, cents = "0.67", fx = true }: Staging = {}) {
  const { staging, env } = stagingSetup(named);
  const today = new Date().toISOString().slice(0, 10);
  const rate = (minorPerUnit: string, effectiveAt: string) => f.db.execute(
    `INSERT INTO neo_cost_rates (id, provider, product, model, operation, market, category, unit, currency, effective_at,
       tiers, monthly_free_units, source_url, verified_on, confidence)
     VALUES ($1,'meta','whatsapp','','send','NG','service','message','USD',$2,$3::jsonb,1000,'https://pricing.example.test/rates',$4,'verified')`,
    [randomUUID(), effectiveAt, JSON.stringify([{ from: "0", minorPerUnit }]), today]);
  if (cents !== null) await rate(cents, minutes(-120));
  if (fx) await f.db.execute(`INSERT INTO neo_cost_fx_rates (id,currency,effective_on,ngn_minor_per_minor,source_url,verified_on,confidence)
    VALUES ($1,'USD',$2,'1500','https://pricing.example.test/fx',$2,'verified')`, [randomUUID(), today]);
  const sends: WhatsAppOutboundMessage[] = [];
  const replies: WhatsAppOutboundMessage[] = [];
  const access = commerceWhatsAppAccessPolicy(env);
  assert.equal(access.openStaging?.reminderTo, named);
  const guarded = createCertifiedWhatsAppProvider(f.db, { name: "meta", async sendMessage(message: WhatsAppOutboundMessage) {
    if (message.commandContext?.idempotencyKey.includes(":whatsapp_response:")) {
      replies.push(message);
      return { providerMessageId: `wamid.${message.commandContext.commandId}` };
    }
    sends.push(message);
    if (failure === "429" || failure === "400") throw new ProviderResponseError("Refused", {}, Number(failure));
    if (failure === "timeout") throw new Error("No reply");
    return { providerMessageId: `wamid.${randomUUID()}` };
  } } as unknown as WhatsAppProvider, { required: !certified, target: { environment: "staging-fixture", provider: "meta", capability: "whatsapp",
    adapterVersion: "test", callbackUrl: "https://example.invalid/webhooks/whatsapp", credentialVersion: "v1" } }, access);
  const compose = (to = named) => composeReminderDelivery(f.db, { ...env, STAGING_REMINDER_SENDS: `1:${to}` },
    new Map([[route.routeId, staging]]), new Map([[route.routeId, guarded]]), { routeId: route.routeId, recipient: to })!;
  const delivery = compose();
  await f.db.execute(
    `INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1, $2, $3, now())`,
    [f.participantId, route.routeId, notificationRouteBinding(staging)]);

  let last = "";
  let wamid = "";
  /** What the last reminder turn said it acted on and made, as private-turn.ts puts it on the reply. */
  let links: ReminderLinks = { on: [], made: [] };
  /** One WhatsApp message as the signed webhook stores it, with the provider's own time, and Neo's reply to it. */
  async function signed(at: string, answer?: (eventId: string) => ReturnType<typeof taskConversation>, said: { body?: string; quotedMessageId?: string } = {}, stored = at) {
    const eventId = `wamid.${randomUUID()}`;
    const { event } = await receiveInboxEvent(f.db, { tenantId: "neo", domain: "commerce", provider: "meta", eventType: "whatsapp_message",
      providerEventId: `${route.routeId}:${eventId}`, conversationKey: `${route.routeId}:${phone}`, occurredAt: at, now: stored,
      payload: { ...said, eventId, fromPhoneNumber: phone, occurredAt: at, channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId } },
      completed: { outcome: "processed", result: {} } });
    last = event.id;
    wamid = eventId;
    links = { on: [], made: [] };
    const reply = (await answer?.(eventId))!;
    answered = await sent(stored, reply?.choices, links);
    return reply;
  }
  /** Moves everything on record two hours back, so the test's hour is over. */
  async function pass() {
    for (const table of ["audit_logs", "inbox_events", "outbox_commands"]) await f.db.execute(
      `UPDATE ${table} SET created_at = to_char((created_at::timestamptz - interval '2 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
    await f.db.execute(`UPDATE inbox_events SET occurred_at = to_char((occurred_at::timestamptz - interval '2 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
    await f.db.execute("UPDATE neo_reminders SET created_at = created_at - interval '2 hours'");
    await f.db.execute(`UPDATE platform_pending_confirmations SET ${["created_at", "updated_at", "expires_at"].map((column) =>
      `${column} = to_char((${column}::timestamptz - interval '2 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`).join(", ")}`);
  }
  let answered = false;
  /** A reply to the last message, claimed by a worker as the outbox keeps it. */
  async function queued(at = minutes(-0.05), choices?: { id: string; title: string }[], reminders?: ReminderLinks) {
    const messageType = choices ? "interactive" : "text";
    const { command } = await enqueueOutboxCommand(f.db, { commandType: "whatsapp_send", aggregateType: "conversation",
      aggregateId: `${route.routeId}:${phone}`, payload: { message: { toPhoneNumber: phone, messageType, reminders } },
      idempotencyKey: `${last}:whatsapp_response:${Math.floor(Math.random() * 1e9)}`, orderingSequence: 0, provider: "meta", traceId: randomUUID().replaceAll("-", ""), now: at } as never);
    await f.db.execute("UPDATE outbox_commands SET status = 'processing', attempts = 1 WHERE id = $1", [command.id]);
    const shown = choices && { interactive: { type: "list", body: "Reply", buttonText: "Choose", sections: [{ rows: choices.map(({ id, title }) => ({ id, title })) }] } };
    return { toPhoneNumber: phone, messageType, body: "Reply", reminders, ...shown, channelAddress: { routeId: route.routeId, businessAccountId: route.accountId, phoneNumberId: route.addressId },
      commandContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: 1, timeoutMs: 1000, traceId: command.traceId } } as WhatsAppOutboundMessage;
  }
  const settle = (message: WhatsAppOutboundMessage, status: string, reference: string | null) => f.db.execute(
    "UPDATE outbox_commands SET status = $2, provider_reference = $3 WHERE id = $1", [message.commandContext!.commandId, status, reference]);
  /** The reply through the real send guard. False when the guard refused it. */
  async function transmit(message: WhatsAppOutboundMessage) {
    try {
      await settle(message, "completed", (await guarded.sendMessage(message)).providerMessageId);
      return true;
    } catch (error) {
      assert.match(String(error), /staging reminder test/);
      await settle(message, "dead_letter", null);
      return false;
    }
  }
  const sent = async (at?: string, choices?: { id: string; title: string }[], reminders?: ReminderLinks) => {
    const reply = await queued(at, choices, reminders);
    const left = await transmit(reply);
    // What the guard recorded carries the same backdated time as the reply.
    if (at) await f.db.execute("UPDATE audit_logs SET created_at = $2 WHERE entity_id = $1", [reply.commandContext!.commandId, at]);
    return left;
  };
  const turn = (at: string, eventId: string, said: { text?: string; choiceId?: string }) => f.db.transaction((tx) => taskConversation(tx, {
    tenantId: "neo", routeId: route.routeId, userId: f.participantId, now: at, eventId, context: canonicalEntryFromVerifiedRoute(staging, phone)!, links, ...said }));
  /** Asked three minutes ago for two minutes later and confirmed at once, so it is due now and its notice is waiting. */
  async function ask(asked = -3) {
    const review = await signed(minutes(asked), (id) => turn(minutes(asked), id, { text: "Remind me in two minutes to call my mum." }));
    const confirm = review.choices!.find((choice) => choice.title === "Confirm reminder")!.id;
    await signed(minutes(asked + 0.2), (id) => turn(minutes(asked + 0.2), id, { choiceId: confirm }));
    await sweepNeoTaskWakes(f.db);
    await runDurableWorkerOnce(f.db, { inbox: () => ({}), taskWakeOutbox: neoTaskWakeOutbox, notificationsEnabled: false,
      outbox: () => assert.fail("Nothing else is due") });
    const wake = await f.db.queryOne<{ id: string }>("SELECT id FROM neo_task_wake_occurrences ORDER BY due_at DESC LIMIT 1");
    assert.ok(wake, "the reminder came due");
    return wake.id;
  }
  const tick = (now?: string) => runDurableWorkerOnce(f.db, {
    inbox: () => ({}), notificationsEnabled: delivery.scope,
    outbox: (command) => dispatchNotification(f.db, command, delivery.runtime),
  }, { now });
  const counted = async () => (await f.db.query("SELECT 1 FROM audit_logs WHERE action = 'notification.reminder_reserved'")).length;
  return { delivery, compose, guarded, sends, replies, tick, staging, counted, rate, ask, sent, signed, turn, queued, transmit, settle, pass, answered: () => answered, wamid: () => wamid };
}

const spent = { state: "held", reasonCode: "budget_unavailable" };

test("staging sends the one reminder its owner asked for and confirmed, with no certification on record", () => withDb(async (f) => {
  const staged = await openStaging(f);
  assert.equal(await staged.delivery.available(staged.staging, phone), true);
  assert.equal(await staged.delivery.available(staged.staging, "+2348019700099"), false, "somebody else's number");
  assert.equal(await staged.delivery.available(staged.staging, phone, minutes(25 * 60)), false);
  const occurrence = await staged.ask();
  await staged.tick();
  assert.deepEqual(staged.sends.map((message) => [message.toPhoneNumber, message.messageType, message.body]), [[phone, "interactive", "Reminder: call my mum"]]);
  assert.equal((await f.status(occurrence))?.state, "accepted");
  assert.deepEqual(await f.db.query("SELECT id FROM provider_certification_runs"), []);
  const [line] = await f.db.query("SELECT * FROM audit_logs WHERE action = 'notification.reminder_reserved'");
  assert.doesNotMatch(JSON.stringify(line), new RegExp(`${phone.slice(1)}|${f.participantId}|mum`), "the record names nobody");
  assert.match(JSON.stringify(line), /1005/, "US$0.0067 in kobo at the recorded exchange rate, with no free allowance assumed");
}));

/** Every way the evidence or the money can fall short once the reminder is due. Nothing is sent and nothing is used up. */
for (const [what, change] of [
  ["the request is not a stored WhatsApp message", "DELETE FROM inbox_events WHERE receipt_order = (SELECT min(receipt_order) FROM inbox_events)"],
  ["the tap is not a stored WhatsApp message", "DELETE FROM inbox_events WHERE receipt_order = (SELECT max(receipt_order) FROM inbox_events)"],
  ["the messages came from a test provider", "UPDATE inbox_events SET provider = 'mock'"],
  ["the messages came from another person", "UPDATE inbox_events SET conversation_key = 'commerce-reminder:+2348019700099'"],
  ["the messages reached another number", "UPDATE inbox_events SET payload_json = replace(payload_json, 'test-number', 'other-number')"],
  ["the messages are more than a day old", `UPDATE inbox_events SET occurred_at = '2020-01-01T00:00:00.000Z',
     payload_json = jsonb_set(payload_json::jsonb, '{occurredAt}', '"2020-01-01T00:00:00.000Z"')::text`],
  ["WhatsApp gave no time for the messages", "UPDATE inbox_events SET payload_json = (payload_json::jsonb - 'occurredAt')::text"],
  ["the request was erased", "UPDATE inbox_events SET privacy_erased_at = now() WHERE receipt_order = (SELECT min(receipt_order) FROM inbox_events)"],
  ["the reminder was set up before the test", "DELETE FROM audit_logs WHERE action = 'notification.reminder_test_sent'"],
  ["only an old reply, sent again after the confirmation, is from the test", `UPDATE audit_logs SET created_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`],
  ["the request came long before the test", "UPDATE inbox_events SET created_at = '2020-01-01T00:00:00.000Z' WHERE receipt_order = (SELECT min(receipt_order) FROM inbox_events)"],
  ["the review was not completed", "UPDATE platform_pending_confirmations SET status = 'cancelled'"],
  ["the review was for another time", "UPDATE platform_pending_confirmations SET canonical_payload_json = jsonb_set(canonical_payload_json::jsonb, '{when,at}', '\"2027-01-01T00:00:00.000Z\"')::text"],
  ["the review was for other words", "UPDATE platform_pending_confirmations SET canonical_payload_json = jsonb_set(canonical_payload_json::jsonb, '{text}', '\"something else\"')::text"],
  ["the reminder moved since", "UPDATE neo_task_wake_rules SET revision = revision + 1"],
  ["the reminder came due more than ten minutes ago", "UPDATE neo_task_wake_occurrences SET due_at = now() - interval '11 minutes'"],
  ["the reminder is not due yet", "UPDATE neo_task_wake_occurrences SET due_at = now() + interval '1 minute'"],
] as const) {
  test(`staging sends nothing when ${what}`, () => withDb(async (f) => {
    const staged = await openStaging(f);
    const occurrence = await staged.ask();
    assert.equal(Number((await f.db.execute(change)).changes) > 0, true);
    await staged.tick();
    assert.equal(staged.sends.length, 0);
    assert.equal(await staged.counted(), 0);
    assert.deepEqual(await f.status(occurrence), spent);
  }));
}

for (const [what, options] of [["another number is named", { named: "+2348019700099" }], ["no price is on record", { cents: null }],
  ["no exchange rate is on record", { fx: false }], ["four messages fit five cents but leave no room for tax", { cents: "0.97" }]] as const) {
  test(`staging promises and sends nothing when ${what}`, () => withDb(async (f) => {
    const staged = await openStaging(f, options);
    assert.equal(await staged.delivery.available(staged.staging, phone), false);
    const occurrence = await staged.ask();
    await staged.tick();
    assert.equal(staged.sends.length, 0);
    assert.equal(await staged.counted(), 0);
    assert.deepEqual(await f.status(occurrence), spent);
  }));
}

// At US$0.0067 and room for tax five messages fit: the request's reply, the "saved" reply, one more, the reminder and its answer.
for (const [extra, goes] of [[1, true], [2, false]] as const) {
  test(`with ${extra} more replies sent during the test the reminder ${goes ? "still goes" : "is held"}`, () => withDb(async (f) => {
    const staged = await openStaging(f);
    const occurrence = await staged.ask();
    for (let i = 0; i < extra; i++) assert.equal(await staged.sent(), true);
    await staged.tick();
    assert.equal(staged.sends.length, goes ? 1 : 0);
    assert.equal((await f.status(occurrence))?.state, goes ? "accepted" : "held");
    assert.equal(await staged.counted(), goes ? 1 : 0);
  }));
}

test("withdrawn permission stops the one reminder", () => withDb(async (f) => {
  const staged = await openStaging(f);
  const occurrence = await staged.ask();
  await setNotificationPurposeConsent(f.db, f.participantId, "task_updates", false);
  await staged.tick();
  assert.equal(staged.sends.length, 0);
  assert.equal(await staged.counted(), 0);
  assert.deepEqual(await f.status(occurrence), { state: "suppressed", reasonCode: "consent_required" });
}));

for (const [outcome, failure] of [["accepted", undefined], ["unknown", "timeout"], ["told to retry", "429"], ["refused", "400"]] as const) {
  test(`one ${outcome} attempt is the only one, after a restart, an erasure and a new number`, () => withDb(async (f) => {
    // A tiny price, so only the one attempt can be what stops the second.
    const staged = await openStaging(f, { failure, cents: "0.01" });
    await staged.ask();
    await staged.tick();
    assert.equal(staged.sends.length, 1);
    const later = minutes(2);
    staged.delivery.runtime.clock = () => later;
    await staged.tick(later);
    assert.equal(staged.sends.length, 1, "not tried again");
    const second = await staged.ask();
    await staged.tick(later);
    assert.deepEqual(await f.status(second), spent);
    await f.db.execute("DELETE FROM neo_notification_attempts");
    assert.equal(await staged.compose().available(staged.staging, phone), false, "a new process reads the same record");
    assert.equal(await staged.compose("+2348019700099").available(staged.staging, "+2348019700099"), false, "a new setting is no new attempt");
    assert.equal(staged.sends.length, 1);
    assert.equal(await staged.counted(), 1);
  }));
}

test("workers reserving at the same moment get one attempt between them", () => withDb(async (f) => {
  const staged = await openStaging(f);
  const intents = [{ eventType: "reminder", participantId: f.participantId, routeId: route.routeId } as NotificationIntent];
  const reserve = () => f.db.transaction((tx) => staged.compose().runtime.reserve!(tx, {
    deliveryId: randomUUID(), attemptId: randomUUID(), intents, estimatedMinor: 1005, at: new Date().toISOString(),
    category: "service", routeId: route.routeId, routeBinding: notificationRouteBinding(staged.staging), provider: "meta", environment: "staging",
  }));
  const taken = await Promise.all(Array.from({ length: 5 }, reserve));
  assert.equal(taken.filter(Boolean).length, 1);
  assert.equal(await staged.counted(), 1);
}));

test("a price that rises, or a check that cannot be read, after the attempt is taken stops it and uses it up", async () => {
  for (const cause of ["price", "unreadable"]) await withDb(async (f) => {
    const staged = await openStaging(f);
    const occurrence = await staged.ask();
    if (cause === "unreadable") dropConnection(staged, 3);
    else {
      const read = staged.delivery.runtime.sendStillFree!;
      staged.delivery.runtime.sendStillFree = async (...args) => { await staged.rate("0.68", minutes(-60)); return await read(...args); };
    }
    await staged.tick();
    await staged.tick(minutes(1));
    assert.equal(staged.sends.length, 0, cause);
    assert.equal(await staged.counted(), 1, cause);
    assert.deepEqual(await f.status(occurrence), spent, cause);
  });
});

test("without certification the send guard passes this one reminder and nothing like it", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  const check = staged.guarded.prepareMessageSend!;
  const refused = (message: WhatsAppOutboundMessage, why: string) => assert.rejects(async () => { await check(message); }, /certification|staging reminder test/, why);
  const undone = new Error("undo");
  /** What the guard decides after this change, which is then undone with anything it wrote. */
  const decide = async (asked: WhatsAppOutboundMessage, change?: string, reading = (tx: AppDatabase) => tx) => {
    let decision: string | undefined;
    await f.db.transaction(async (tx) => {
      if (change) await tx.execute(change);
      decision = await ownerTestDecision({ queryOne: tx.queryOne.bind(tx), query: tx.query.bind(tx), transaction: (action: (held: AppDatabase) => unknown) => action(reading(tx)) } as unknown as AppDatabase, asked, phone);
      throw undone;
    }).catch((error: unknown) => { if (error !== undone) throw error; });
    return decision;
  };
  const adapters = staged.delivery.runtime.adapters as Map<string, NotificationAdapter>;
  const adapter = adapters.get(route.routeId)!;
  let message: WhatsAppOutboundMessage | undefined;
  adapters.set(route.routeId, { prepare(input) {
    const prepared = adapter.prepare(input);
    return { ...prepared, async send() {
      // The message as the adapter builds it, while its attempt is in progress.
      const sending = staged.guarded.sendMessage;
      staged.guarded.sendMessage = async (built) => { message = built; return { providerMessageId: "wamid.fixture" }; };
      await prepared.send();
      staged.guarded.sendMessage = sending;
      const real = message!;
      assert.equal(await decide(real), "reminder");
      await refused({ ...real, commandContext: undefined }, "no attempt");
      await refused({ ...real, commandContext: { ...real.commandContext!, commandId: "other", idempotencyKey: "other" } }, "another attempt");
      await refused({ ...real, toPhoneNumber: "+2348019700099" }, "another person");
      await refused({ ...real, channelAddress: { ...real.channelAddress!, phoneNumberId: "other" } }, "another number");
      await refused({ ...real, channelAddress: { ...real.channelAddress!, routeId: "other" } }, "another route");
      await refused({ ...real, body: "Something else" }, "other words");
      const shown = real.interactive as { type: "button"; body: string; buttons: { id: string; title: string }[] };
      await refused({ ...real, interactive: { ...shown, buttons: shown.buttons.map((button) => ({ ...button, id: button.id + "9" })) } }, "other buttons");
      await refused({ ...real, interactive: { ...shown, footer: "Visit example.test" } } as WhatsAppOutboundMessage, "an added footer");
      await refused({ ...real, interactive: { type: "cta_url", body: shown.body, buttonText: "Open", url: "https://example.test" } } as unknown as WhatsAppOutboundMessage, "a link");
      // A STOP that arrives while the cost is being read is still seen, because permission is read last.
      const waiting = `INSERT INTO neo_notification_ingress (inbox_event_id, receipt_order, phone, route_id, route_binding)
        SELECT id, receipt_order, '${phone}', 'commerce-reminder', 'x' FROM inbox_events LIMIT 1 ON CONFLICT DO NOTHING`;
      let stops = 0;
      const slow = (tx: AppDatabase) => new Proxy(tx, { get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        return typeof value !== "function" ? value : async (...args: unknown[]) => {
          if (String(args[0]).includes("neo_cost_fx_rates")) { stops += 1; await target.execute(waiting); }
          return await (value as (...all: unknown[]) => unknown).apply(target, args);
        };
      } });
      assert.equal(await decide(real, undefined, slow), "refused", "a STOP during the cost check");
      assert.ok(stops > 0);
      await refused({ ...real, messageType: "template", template: { name: "reminder", languageCode: "en", components: [] } }, "a template");
      for (const [why, change] of [
        ["finished attempt", "UPDATE neo_notification_attempts SET state = 'accepted'"],
        ["attempt never taken", "DELETE FROM audit_logs WHERE action = 'notification.reminder_reserved'"],
        ["permission withdrawn", "UPDATE neo_notification_permissions SET granted = false"],
        ["everything paused", `INSERT INTO neo_notification_preferences (participant_id, paused_until) VALUES ('${f.participantId}', now() + interval '1 hour')
           ON CONFLICT (participant_id) DO UPDATE SET paused_until = EXCLUDED.paused_until`],
        ["reminders paused", "UPDATE neo_notification_permissions SET paused_until = now() + interval '1 hour' WHERE scope = 'purpose'"],
        ["cancelled reminder", "UPDATE neo_notification_intents SET suppressed_reason = 'superseded'"],
        ["unsigned tap", "DELETE FROM inbox_events WHERE receipt_order = (SELECT max(receipt_order) FROM inbox_events)"],
        ["a message waiting to be read", waiting],
        ["an earlier review", "DELETE FROM audit_logs WHERE action = 'notification.reminder_test_sent'"],
      ] as const) assert.equal(await decide(real, change), "refused", why);
      await check(real);
      await refused(real, "let out once already");
      return { providerReference: "wamid.fixture" };
    } };
  } });
  await staged.tick();
  assert.ok(message);
  assert.deepEqual(await f.db.query("SELECT state FROM neo_notification_attempts"), [{ state: "accepted" }]);
}));

/** Everything that reached WhatsApp during the test. At US$0.0067 and room for tax it may never pass five. */
const delivered = (staged: Awaited<ReturnType<typeof openStaging>>) => staged.sends.length + staged.replies.length;

test("replaying the reminder's buttons cannot take the whole test past five cents, and nobody else is held to it", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  await staged.tick();
  assert.equal(staged.sends.length, 1);
  const [done] = (staged.sends[0]!.interactive as { buttons: { id: string }[] }).buttons;
  for (let tap = 0; tap < 8; tap++) await staged.signed(minutes(-0.05), (id) => staged.turn(minutes(-0.05), id, { choiceId: done!.id }));
  assert.equal(delivered(staged), 5);
  const reply = await staged.queued();
  assert.equal(await ownerTestDecision(f.db, reply, phone), "refused");
  assert.equal(await ownerTestDecision(f.db, { ...reply, toPhoneNumber: "+2348019700099" }, phone), "other");
  const lines = await f.db.query("SELECT * FROM audit_logs WHERE action = 'notification.reminder_test_sent'");
  assert.equal(lines.length, 5);
  assert.doesNotMatch(JSON.stringify(lines), new RegExp(`${phone.slice(1)}|${f.participantId}|mum`), "the record names nobody");
}));

test("every message counts from the first: a question, an older reply still waiting, and anything that cannot be traced is refused", () => withDb(async (f) => {
  const staged = await openStaging(f);
  // Neo asks for a clearer time, so no review exists yet.
  await staged.signed(minutes(-5));
  const older = await Promise.all([staged.queued(minutes(-4)), staged.queued(minutes(-4))]);
  await staged.ask();
  assert.equal(await staged.sent(), true);
  const left = await Promise.all(older.map((message) => staged.transmit(message)));
  assert.deepEqual(left.sort(), [false, true], "one place is left for two older replies");
  assert.equal(delivered(staged), 5);
  const fresh = await staged.queued();
  for (const message of [{ ...fresh, commandContext: undefined }, { ...fresh, messageType: "template" as const }]) {
    await f.db.execute("DELETE FROM audit_logs");
    assert.equal(await ownerTestDecision(f.db, message, phone), "refused");
  }
}));

test("replies leaving together stay inside five cents between them", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  const left = await Promise.all(Array.from({ length: 12 }, () => staged.sent()));
  assert.equal(left.filter(Boolean).length, 3);
  assert.equal(delivered(staged), 5);
}));

test("a reminder and replies leaving together stay inside five cents", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  assert.equal(await staged.sent(), true);
  await Promise.all([staged.tick(), ...Array.from({ length: 4 }, () => staged.sent())]);
  assert.ok(delivered(staged) <= 5, `${delivered(staged)} sent`);
}));

test("an operator replay does not give back what a timed out reply may have cost", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  for (let i = 0; i < 2; i++) assert.equal(await staged.sent(), true);
  const reply = await staged.queued();
  const id = reply.commandContext!.commandId;
  assert.equal(await staged.transmit(reply), true, "the fifth");
  // WhatsApp took it, but Neo never heard.
  await f.db.execute("UPDATE outbox_commands SET status = 'reconciling', provider_reference = NULL WHERE id = $1", [id]);
  await replayOutboxCommand(f.db, id, { actorType: "admin", actorId: "operator" });
  await f.db.execute("UPDATE outbox_commands SET status = 'processing', attempts = 1 WHERE id = $1", [id]);
  assert.equal(await staged.transmit(reply), false, "the sixth");
  assert.equal(delivered(staged), 5);
}));

test("a price that falls during the test does not give back what was spent", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  for (let i = 0; i < 3; i++) assert.equal(await staged.sent(), true);
  await staged.rate("0.6", minutes(-60));
  assert.equal(await staged.sent(), false, "4.355 cents are set aside and 0.78 more would pass five");
}));

/** Whether Neo's reply to this message leaves. */
async function replies(staged: Awaited<ReturnType<typeof openStaging>>, said: { text?: string; choiceId?: string; quotedMessageId?: string }) {
  const at = minutes(-0.05);
  const { quotedMessageId, ...turn } = said;
  await staged.signed(at, (id) => staged.turn(at, id, turn), { body: said.choiceId ?? said.text, quotedMessageId });
  return staged.answered();
}

test("the test ends by itself: ordinary replies resume, and what belongs to the test stays inside five cents", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  await staged.tick();
  const { provider_reference: reminder } = (await f.db.queryOne<{ provider_reference: string }>("SELECT provider_reference FROM neo_notification_attempts"))!;
  const done = (staged.sends[0]!.interactive as { buttons: { id: string }[] }).buttons[0]!.id;
  for (let i = 0; i < 2; i++) assert.equal(await staged.sent(), true);
  const waiting = await staged.queued();
  assert.equal(await replies(staged, { text: "Show my reminders" }), false, "five have gone, and the test is still on");
  await staged.pass();
  assert.equal(await staged.transmit(waiting), false, "an answer held over from the test");
  for (let i = 0; i < 9; i++) assert.equal(await replies(staged, { text: "Show my reminders" }), true, "ordinary replies are back, without a limit");
  assert.equal(await replies(staged, { choiceId: done, quotedMessageId: reminder }), false, "a button replayed after the test");
  assert.equal(await replies(staged, { choiceId: done }), false, "the same button with no quote");
  assert.equal(await replies(staged, { text: "What is this?", quotedMessageId: reminder }), false, "a quote of the reminder");
  assert.equal(await replies(staged, { text: "Show my reminders" }), true);
  assert.equal(await staged.delivery.available(staged.staging, phone), false, "no second reminder");
  assert.equal((await f.db.query("SELECT 1 FROM audit_logs WHERE action = 'notification.reminder_test_sent'")).length, 5);
}));

type Domain = "commerce" | "homes" | "neo-registration";

/** The three staging numbers behind their real access policies, sharing one database. Nothing leaves the process. */
function numbers(f: Fixture, named: string | null = phone) {
  const env = { ...stagingSetup().env, STAGING_REMINDER_SENDS: named ? `1:${named}` : "" } as RuntimeEnv;
  const commerce = commerceWhatsAppAccessPolicy(env);
  const policies: Record<Domain, ClosedBetaPolicy | undefined> = {
    commerce, homes: homesClosedBetaPolicy(env), "neo-registration": registrationStagingPolicy(commerce) };
  const left: { domain: Domain; to: string; id: string }[] = [];
  /** Whether the test's line was already on record, as another connection sees it, when the message left. */
  const paidFirst: boolean[] = [];
  const providers = new Map(Object.entries(policies).map(([domain, policy]) => [domain as Domain, createCertifiedWhatsAppProvider(f.db, {
    name: "meta", async sendMessage(message: WhatsAppOutboundMessage) {
      const id = message.commandContext!.commandId;
      paidFirst.push(!!await new AsyncResource("another connection").runInAsyncScope(() => committed(id)));
      left.push({ domain: domain as Domain, to: message.toPhoneNumber, id });
      return { providerMessageId: `wamid.${id}` };
    } } as unknown as WhatsAppProvider, { required: true, target: { environment: "staging-fixture", provider: "meta", capability: "whatsapp",
    adapterVersion: "test", callbackUrl: "https://example.invalid/webhooks/whatsapp", credentialVersion: "v1" } }, policy)]));
  const committed = AsyncResource.bind((id: string) =>
    f.db.queryOne("SELECT 1 FROM audit_logs WHERE action = 'notification.reminder_test_sent' AND entity_id = $1", [id]));
  /** A signed message to one of the numbers, and its queued reply in the shape that number's own queue gives it. */
  async function reply(domain: Domain, to = phone, body = "Hello", quotedMessageId?: string) {
    const at = new Date().toISOString();
    const routeId = `${domain}-number`;
    const eventId = `wamid.${randomUUID()}`;
    const { event } = await receiveInboxEvent(f.db, { tenantId: "neo", domain, provider: "meta", eventType: "whatsapp_message",
      providerEventId: `${routeId}:${eventId}`, conversationKey: `${routeId}:${to}`, occurredAt: at, now: at,
      payload: { eventId, quotedMessageId, body, fromPhoneNumber: to, occurredAt: at }, completed: { outcome: "processed", result: {} } });
    const registration = domain === "neo-registration";
    const key = registration ? `neo-registration-reply:${event.id}` : `${event.id}:whatsapp_response:0`;
    const { command } = await enqueueOutboxCommand(f.db, { tenantId: "neo", domain, commandContractVersion: "fixture-v1", commandType: "whatsapp_send",
      aggregateType: registration ? "neo_registration_delivery" : "conversation", aggregateId: registration ? key : `${routeId}:${to}`,
      payload: registration ? { kind: "help", sourceId: event.id } : { message: { toPhoneNumber: to, messageType: "text" } },
      idempotencyKey: key, orderingSequence: 0, provider: "meta", traceId: randomUUID().replaceAll("-", ""), now: at } as never);
    await f.db.execute("UPDATE outbox_commands SET status = 'processing', attempts = 1 WHERE id = $1", [command.id]);
    return { domain, eventId, message: { toPhoneNumber: to, messageType: "text", body: "Reply",
      channelAddress: { routeId, businessAccountId: route.accountId, phoneNumberId: domain },
      commandContext: { commandId: command.id, idempotencyKey: key, attempt: 1, timeoutMs: 1000, traceId: command.traceId } } as WhatsAppOutboundMessage };
  }
  const send = async ({ domain, message }: Awaited<ReturnType<typeof reply>>) => {
    try { await providers.get(domain)!.sendMessage(message); return true; }
    catch (error) { assert.match(String(error), /staging reminder test/); return false; }
  };
  const spent = async () => (await f.db.query<{ entity_id: string }>("SELECT entity_id FROM audit_logs WHERE action = 'notification.reminder_test_sent'")).map((line) => line.entity_id);
  return { reply, send, left, paidFirst, spent };
}
const everyNumber: Domain[] = ["commerce", "homes", "neo-registration"];

test("Commerce, Homes and registration replies to the person in the test are paid from one total, one after another", () => withDb(async (f) => {
  await openStaging(f);
  const staging = numbers(f);
  const went: boolean[] = [];
  for (let i = 0; i < 9; i++) went.push(await staging.send(await staging.reply(everyNumber[i % 3]!)));
  assert.deepEqual(went, [true, true, true, true, true, false, false, false, false]);
  assert.deepEqual(staging.left.map(({ domain }) => domain), ["commerce", "homes", "neo-registration", "commerce", "homes"]);
  assert.deepEqual((await staging.spent()).sort(), staging.left.map(({ id }) => id).sort(), "one payment for each message that left");
  assert.deepEqual(staging.paidFirst, [true, true, true, true, true], "each was on record before it left");
}));

test("replies leaving all three numbers together at the limit stay inside it, and nobody else is held up", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  const staging = numbers(f);
  assert.equal(await staging.send(await staging.reply("homes")), true);
  const other = "+2348019700099";
  const [mine, theirs] = [[], []] as Awaited<ReturnType<typeof staging.reply>>[][];
  for (const domain of [...everyNumber, ...everyNumber, ...everyNumber]) {
    mine!.push(await staging.reply(domain));
    theirs!.push(await staging.reply(domain, other));
  }
  const [went, free] = await Promise.all([Promise.all(mine!.map(staging.send)), Promise.all(theirs!.map(staging.send)), staged.tick()]);
  // Three are gone already: the review, "saved" and the Homes reply. The reminder may take one of the last two places.
  const gone = 3 + went.filter(Boolean).length + staged.sends.length;
  assert.equal(gone, 5);
  assert.equal((await staging.spent()).length, 5);
  assert.deepEqual(free, Array(9).fill(true), "another person on the same numbers");
  assert.ok(!(await staging.spent()).some((id) => theirs!.some(({ message }) => message.commandContext!.commandId === id)));
}));

test("a Homes notice sent from inside a transaction is paid for outside it, and a rollback gives nothing back", () => withDb(async (f) => {
  await openStaging(f);
  const staging = numbers(f);
  const notice = await staging.reply("homes");
  await assert.rejects(f.db.transaction(async () => {
    assert.equal(await staging.send(notice), true);
    throw new Error("lost after the send");
  }), /lost after the send/);
  assert.deepEqual(staging.paidFirst, [true]);
  assert.deepEqual(await staging.spent(), [notice.message.commandContext!.commandId]);
}));

test("after the test Homes and registration answer as usual, except what was held over from it", () => withDb(async (f) => {
  const { staged } = await afterTest(f);
  const staging = numbers(f);
  const held = await Promise.all(everyNumber.map((domain) => staging.reply(domain)));
  await staged.pass();
  for (const reply of held) assert.equal(await staging.send(reply), false, `held over on ${reply.domain}`);
  for (const domain of everyNumber) assert.equal(await staging.send(await staging.reply(domain)), true, domain);
  // The same with the setting emptied.
  const emptied = numbers(f, null);
  for (const reply of held) assert.equal(await emptied.send(reply), false, `${reply.domain} with no setting`);
  for (const domain of everyNumber) assert.equal(await emptied.send(await emptied.reply(domain)), true, domain);
  assert.equal((await staging.spent()).length, 5);
}));

/** One message after the test, and what Neo answered with its clock at `heard`. `left` is whether the answer was let out. */
async function says(staged: Awaited<ReturnType<typeof openStaging>>, said: { text?: string; choiceId?: string; quotedMessageId?: string }, heard = new Date().toISOString()) {
  const at = new Date().toISOString();
  const { quotedMessageId, ...turn } = said;
  const reply = await staged.signed(at, (id) => staged.turn(heard, id, turn), { body: said.choiceId ?? said.text, quotedMessageId });
  return { left: staged.answered(), reply };
}

/** The test is over and its five messages have gone, so whatever still belongs to it is refused. */
async function afterTest(f: Fixture) {
  const staged = await openStaging(f);
  await staged.ask();
  await staged.tick();
  const [done, , reschedule] = (staged.sends[0]!.interactive as { buttons: { id: string }[] }).buttons;
  for (let i = 0; i < 2; i++) assert.equal(await staged.sent(), true);
  const { provider_reference: reminder } = (await f.db.queryOne<{ provider_reference: string }>("SELECT provider_reference FROM neo_notification_attempts"))!;
  const left = async (said: Parameters<typeof says>[1]) => (await says(staged, said)).left;
  return { staged, left, reminder, done: done!.id, reschedule: reschedule!.id };
}

test("after the test words decide nothing: general requests are ordinary at once, and what resolves to its reminder counts at any age", () => withDb(async (f) => {
  const { staged, left, reminder } = await afterTest(f);
  // Asked during the test and answered after it.
  await staged.signed(minutes(-0.05), undefined, { body: "Show my reminders" });
  const delayed = await staged.queued();
  await staged.pass();
  await f.db.execute("UPDATE outbox_commands SET created_at = $2 WHERE id = $1", [delayed.commandContext!.commandId, minutes(0)]);
  assert.equal(await staged.transmit(delayed), false, "a delayed reply");
  const { reply: list, left: shown } = await says(staged, { text: "Show my reminders" });
  assert.equal(shown, true);
  assert.match(list!.body, /call my mum/, "the test's own reminder is on the list");
  for (const text of ["show reminders?", "Manage reminders", "Reminder times", "Stop everything", "Show pending reminders", "Did my reminder go out?",
    "What do you remember about me", "Forget this", "Hello", "What is the weather?"]) assert.equal(await left({ text }), true, text);
  assert.equal(await left({ text: "Show my reminders", quotedMessageId: "wamid.something-else" }), true, "every message of the test is known, so this is not one");
  assert.equal(await left({ text: "Show my reminders", quotedMessageId: reminder }), false);
  for (const text of ["Pause my reminder", "Cancel reminder", "Reminder 1"]) {
    await says(staged, { text: "Show my reminders" });
    assert.equal(await left({ text }), false, text);
  }
  const { reply: fresh } = await says(staged, { text: "Show my reminders" });
  assert.equal(await left({ choiceId: fresh!.choices![0]!.id }), false);
  // An ended reminder leaves the list after a day. Then the same words find nothing of the test.
  const { reply: gone, left: later } = await says(staged, { text: "Pause my reminder" }, minutes(3 * 24 * 60));
  assert.match(gone!.body, /No reminders here/);
  assert.equal(later, true);
}));

test("after the test a button of a question the person deleted still counts, with no quote", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  await staged.tick();
  const reschedule = (staged.sends[0]!.interactive as { buttons: { id: string }[] }).buttons[2]!.id;
  const { reply: question, left: asked } = await says(staged, { choiceId: reschedule });
  assert.equal(asked, true, "the fourth");
  assert.equal((await says(staged, { text: "Forget this" })).left, true, "the fifth");
  assert.equal(await f.db.queryOne("SELECT 1 FROM platform_pending_confirmations WHERE id = $1", [question!.choices![0]!.id.split(":")[1]]), undefined, "the question is gone");
  await staged.pass();
  const { reply, left } = await says(staged, { choiceId: question!.choices![0]!.id });
  assert.match(reply!.body, /no longer available/);
  assert.equal(left, false);
  assert.equal(delivered(staged), 5);
}));

test("after the test a quote of what the person wrote in it counts, on every number", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  const asked = (await f.db.query<{ id: string }>("SELECT payload_json::jsonb ->> 'eventId' AS id FROM inbox_events ORDER BY receipt_order")).map(({ id }) => id);
  const staging = numbers(f);
  const elsewhere = [] as Awaited<ReturnType<typeof staging.reply>>[];
  for (const domain of everyNumber) elsewhere.push(await staging.reply(domain));
  for (const reply of elsewhere) assert.equal(await staging.send(reply), true);
  await staged.pass();
  const before = await says(staged, { text: "Hello" });
  const ordinary = staged.wamid();
  assert.equal(before.left, true);
  for (const quotedMessageId of asked) assert.equal((await says(staged, { text: "OK", quotedMessageId })).left, false, "the request or the tap");
  assert.equal((await says(staged, { text: "Show my reminders", quotedMessageId: asked[0] })).left, false);
  assert.equal((await says(staged, { text: "OK", quotedMessageId: ordinary })).left, true, "a quote of something written since");
  for (const { domain, eventId, message } of elsewhere) {
    assert.equal(await staging.send(await staging.reply(domain, phone, "OK", eventId)), false, `their own message to ${domain}`);
    assert.equal(await staging.send(await staging.reply(domain, phone, "OK", `wamid.${message.commandContext!.commandId}`)), false, `the reply from ${domain}`);
    assert.equal(await staging.send(await staging.reply(domain, "+2348019700099", "OK", "wamid.unknown")), true, "another person");
  }
}));

test("a message sent during the test is not fresh because it arrived after it, and neither is one with no time", () => withDb(async (f) => {
  const { staged } = await afterTest(f);
  await staged.pass();
  const list = { body: "Show my reminders" };
  await staged.signed(minutes(-90), undefined, list, minutes(0));
  assert.equal(staged.answered(), false, "WhatsApp had it during the test");
  await staged.signed(minutes(0), undefined, list);
  assert.equal(staged.answered(), true);
  const undated = await staged.queued(minutes(0));
  await f.db.execute("UPDATE inbox_events SET payload_json = (payload_json::jsonb - 'occurredAt')::text WHERE receipt_order = (SELECT max(receipt_order) FROM inbox_events)");
  assert.equal(await staged.transmit(undated), false);
}));

test("after the test a reminder being set up is ordinary, whatever it is called, and the test's own is not", () => withDb(async (f) => {
  const { staged, left, reschedule } = await afterTest(f);
  await staged.pass();
  assert.equal(await left({ text: "Remind me to buy bread" }), true);
  for (const text of ["Show pending reminders", "What's waiting for my approval", "in two hours", "Show pending reminders", "Set a reminder to buy milk"])
    assert.equal(await left({ text }), true, text);
  assert.equal(await left({ choiceId: reschedule }), false);
  assert.equal(await left({ text: "Show pending reminders" }), false, "now it is the test's reminder being changed");
  assert.equal(await left({ text: "Remind me in two hours to buy bread" }), true, "something new, while the test's question is open");
  const { reply: review, left: shown } = await says(staged, { text: "Show pending reminders" });
  assert.match(review!.body, /bread/);
  assert.equal(shown, true);
  assert.equal(await left({ choiceId: review!.choices![0]!.id }), true);
  for (const text of ["Cancel my reminder", "Stop everything", "Did my reminder go out?"]) assert.equal(await left({ text }), true, `${text} with one of their own saved`);
}));

test("erasing the person and emptying the setting does not free the test's buttons and quotes", () => withDb(async (f) => {
  const { staged, done, reschedule, reminder } = await afterTest(f);
  const question = (await f.db.queryOne<{ id: string }>("SELECT id FROM platform_pending_confirmations LIMIT 1"))!.id;
  const request = (await f.db.queryOne<{ id: string }>("SELECT payload_json::jsonb ->> 'eventId' AS id FROM inbox_events ORDER BY receipt_order LIMIT 1"))!.id;
  const reply = (await f.db.queryOne<{ id: string }>("SELECT provider_reference AS id FROM outbox_commands WHERE provider_reference IS NOT NULL LIMIT 1"))!.id;
  await staged.pass();
  // The same changes privacy-fulfilment.ts and the notification and task erasures make.
  await f.db.execute("UPDATE outbox_commands SET canonical_payload_json = '{}', idempotency_key = 'deleted:request:' || id");
  await f.db.execute("UPDATE inbox_events SET conversation_key = 'deleted:request:' || receipt_order, payload_json = '{}'");
  await f.db.execute("DELETE FROM platform_pending_confirmations");
  await eraseParticipantNotifications(f.db, f.participantId, new Date().toISOString());
  await f.db.execute("INSERT INTO neo_task_erased_participants (participant_id, privacy_request_id) VALUES ($1, 'request')", [f.participantId]);
  await erasePersonalNeoTasks(f.db, f.participantId);
  await f.db.execute("DELETE FROM neo_task_erased_participants");
  assert.doesNotMatch(JSON.stringify(await f.db.query("SELECT * FROM audit_logs WHERE action LIKE 'notification.reminder_test_%'")), new RegExp(`${phone.slice(1)}|${f.participantId}|mum|wamid`));

  for (const named of [null, phone]) {
    const staging = numbers(f, named);
    const sends = async (body: string, quotedMessageId?: string) => {
      const at = new Date().toISOString();
      const eventId = `wamid.${randomUUID()}`;
      await staged.signed(at, undefined, { body, quotedMessageId });
      const message = await staged.queued(at);
      return { decision: await ownerTestDecision(f.db, message, named), eventId, staging };
    };
    for (const [body, quoted] of [[done], [reschedule], [`rt:${question}:0`], ["OK", request], ["OK", reply], ["OK", reminder]] as const)
      assert.equal((await sends(body, quoted)).decision, "refused", `${body} ${quoted ?? ""} with ${named ? "the" : "no"} setting`);
    for (const body of ["Hello", "Show my reminders", "Remind me in two hours to buy bread"]) assert.equal((await sends(body)).decision, "other", body);
  }
  assert.equal((await f.db.query("SELECT 1 FROM audit_logs WHERE action = 'notification.reminder_test_sent'")).length, 5);
}));

test("a sign-in reply, which is never queued, counts when it answers the test", () => withDb(async (f) => {
  const { staged, reminder } = await afterTest(f);
  const signIn = (inReplyTo?: { occurredAt?: string; quotedMessageId?: string }) => ({ toPhoneNumber: phone, messageType: "text", body: "Sign in",
    channelAddress: { routeId: route.routeId, businessAccountId: route.accountId, phoneNumberId: route.addressId },
    commandContext: { commandId: "whatsapp_sign_in:1", idempotencyKey: "whatsapp_sign_in:1", attempt: 1, timeoutMs: 1000, traceId: "1", inReplyTo } }) as WhatsAppOutboundMessage;
  assert.equal(await ownerTestDecision(f.db, signIn({ occurredAt: minutes(0) }), phone), "refused", "while the test is on");
  const during = minutes(-60);
  await staged.pass();
  for (const named of [phone, null]) {
    assert.equal(await ownerTestDecision(f.db, signIn({ occurredAt: minutes(0) }), named), "other");
    assert.equal(await ownerTestDecision(f.db, signIn({ occurredAt: minutes(0), quotedMessageId: reminder }), named), "refused", "a quote");
    assert.equal(await ownerTestDecision(f.db, signIn({ occurredAt: new Date(Date.parse(during) - 30 * 60_000).toISOString() }), named), "refused", "asked during the test");
  }
}));

test("after the test every step that began with its reminder still counts, with or without a quote", () => withDb(async (f) => {
  const { staged, left, reschedule } = await afterTest(f);
  await staged.pass();
  const { reply: question, left: asked } = await says(staged, { choiceId: reschedule });
  assert.equal(asked, false);
  assert.equal(await left({ text: "Hello" }), true, "this says nothing about it, even while the question is open");
  for (const said of [
    { text: "What's waiting for my approval" }, { text: "in five minutes to call Mum" }, { text: "in five minutes" }, { text: "Show pending reminders" },
    { choiceId: question!.choices![0]!.id }, { choiceId: question!.choices![0]!.id },
  ]) assert.equal(await left(said), false, JSON.stringify(said));
  await says(staged, { choiceId: reschedule });
  assert.equal(await left({ text: "Forget this" }), false, "it deletes the question it answers");
  assert.equal(await left({ text: "Forget this" }), true, "nothing is left to forget");
}));

test("a reminder asked for during the test and confirmed after it stays part of it, and so does a copy made by snoozing it", () => withDb(async (f) => {
  const { staged, left } = await afterTest(f);
  const { reply: review } = await says(staged, { text: "Remind me every day at 6am to stretch" });
  await staged.pass();
  // The question is moved back into reach, as if the hour had ended two minutes after it was asked.
  await f.db.execute("UPDATE platform_pending_confirmations SET expires_at = $1", [minutes(10)]);
  assert.equal(await left({ choiceId: review!.choices![0]!.id }), false, "the confirmation");
  const row = async (what: RegExp) => {
    const { reply: list, left: shown } = await says(staged, { text: "Show my reminders" });
    assert.equal(shown, true);
    return list!.choices![list!.body.split("\n").filter((line) => /^\d+\. /.test(line)).findIndex((line) => what.test(line))]!.id;
  };
  assert.equal(await left({ choiceId: await row(/stretch/) }), false, "chosen from an ordinary list");
  const { reply: card } = await says(staged, { choiceId: await row(/stretch/) });
  assert.equal(await left({ choiceId: card!.choices!.find((choice) => choice.title.startsWith("Snooze"))!.id }), false);
  const copy = (await f.db.queryOne<{ id: string }>("SELECT task_id AS id FROM neo_reminders WHERE snoozed_from IS NOT NULL"))!.id;
  const list = (await says(staged, { text: "Show my reminders" })).reply!;
  const questions = await f.db.query<{ draft: string }>("SELECT canonical_payload_json AS draft FROM platform_pending_confirmations WHERE status = 'awaiting_confirmation'");
  const options = (JSON.parse(questions[0]!.draft) as { options: { target?: { reminderId: string } }[] }).options;
  assert.equal(await left({ choiceId: list.choices![options.findIndex((option) => option.target?.reminderId === copy)]!.id }), false, "the copy");
}));

test("a reply that was replaced before it could leave still says what it made", () => withDb(async (f) => {
  const { staged, left } = await afterTest(f);
  const at = minutes(-0.05);
  const { reply: review } = await says(staged, { text: "Remind me in two hours to buy bread" });
  await staged.signed(at, (id) => staged.turn(at, id, { choiceId: review!.choices![0]!.id }), { body: review!.choices![0]!.id });
  // As if neither reply had reached the guard.
  await f.db.execute("DELETE FROM audit_logs WHERE after_snapshot::jsonb -> 'made' <> '[]'::jsonb AND action = 'notification.reminder_test_held'");
  await staged.pass();
  const { reply: list } = await says(staged, { text: "Show my reminders" });
  assert.equal(await left({ choiceId: list!.choices!.find((choice) => choice.description?.includes("bread"))!.id }), false);
}));

test("a Homes photo for an interest confirmed during the test counts when it is queued after it", () => withDb(async (f) => {
  const { staged } = await afterTest(f);
  const staging = numbers(f);
  const during = await staging.reply("homes", phone, "homes:interest");
  await staged.pass();
  const after = await staging.reply("homes", phone, "homes:interest");
  for (const [reply, goes] of [[during, false], [after, true]] as const) {
    const inbound = (await f.db.queryOne<{ id: string }>("SELECT id FROM inbox_events WHERE provider_event_id LIKE '%' || $1", [reply.eventId]))!.id;
    const match = randomUUID(), interest = randomUUID();
    await f.db.transaction(async (tx) => {
      await tx.execute("SET LOCAL session_replication_role = replica");
      await tx.execute(`INSERT INTO homes_interests (id, tenant_id, match_id, listing_id, listing_version, subscription_id, subscription_version, seeker_participant_id, status, review_digest, created_at, updated_at)
        VALUES ($1, 'neo', $2, 'listing', 1, 'search', 1, 'seeker', 'expressed', 'digest', $3, $3)`, [interest, match, minutes(0)]);
      await tx.execute(`INSERT INTO platform_pending_confirmations (id, tenant_id, domain, action_type, action_contract_version, payload_schema_version, actor_id, subject_type, subject_id,
          session_id, canonical_payload_json, payload_digest, displayed_summary, status, expires_at, idempotency_key, confirmation_event_id, created_at, updated_at)
        VALUES ($1, 'neo', 'homes', 'express_interest', 'v1', 'v1', 'seeker', 'domain_subject', $2, $1, '{}', $1, 'Review', 'completed', $3, $1, $4, $3, $3)`,
        [randomUUID(), interest, minutes(0), inbound]);
    });
    const { command } = await enqueueOutboxCommand(f.db, { tenantId: "neo", domain: "homes", commandContractVersion: "fixture-v1", commandType: "domain_notification",
      aggregateType: "homes_match", aggregateId: match, payload: { kind: "match_media", matchId: match, seekerParticipantId: "seeker", mediaId: "photo", toPhoneNumber: phone },
      idempotencyKey: `homes-match-media:${match}:photo`, orderingSequence: 0, provider: "meta", traceId: randomUUID().replaceAll("-", "") } as never);
    const photo = { ...reply.message, messageType: "image", mediaUrl: "https://example.test/photo",
      commandContext: { ...reply.message.commandContext!, commandId: command.id, idempotencyKey: command.idempotencyKey } } as WhatsAppOutboundMessage;
    assert.equal(await ownerTestDecision(f.db, photo, phone), goes ? "other" : "refused", goes ? "an interest confirmed since" : "confirmed during the test");
  }
}));

test("nobody else is ever held, whatever they quote", () => withDb(async (f) => {
  await openStaging(f);
  const other = "+2348019700099";
  // The person's first message is a direct sign-in, so no conversation of theirs is on record.
  const signIn = { toPhoneNumber: phone, messageType: "text", body: "Sign in", channelAddress: { routeId: route.routeId, businessAccountId: route.accountId, phoneNumberId: route.addressId },
    commandContext: { commandId: "whatsapp_sign_in:1", idempotencyKey: "whatsapp_sign_in:1", attempt: 1, timeoutMs: 1000, traceId: "1", inReplyTo: { occurredAt: minutes(0) } } } as WhatsAppOutboundMessage;
  assert.equal(await ownerTestDecision(f.db, signIn, phone), "other");
  const staging = numbers(f);
  for (const quoted of ["wamid.their-own-old-link", undefined]) for (const domain of everyNumber)
    assert.equal(await staging.send(await staging.reply(domain, other, "OK", quoted)), true);
  assert.equal(await ownerTestDecision(f.db, { ...signIn, toPhoneNumber: other, commandContext: { ...signIn.commandContext!, inReplyTo: { occurredAt: minutes(0), quotedMessageId: "wamid.x" } } } as WhatsAppOutboundMessage, phone), "other");
  assert.equal((await staging.spent()).length, 1, "only the person's own");
  // Not even with the id of a test message, while it is known whose test it is.
  const own = await staging.reply("commerce");
  assert.equal(await staging.send(own), true);
  await f.db.execute("UPDATE outbox_commands SET status = 'completed', provider_reference = 'wamid.test' WHERE id = $1", [own.message.commandContext!.commandId]);
  const quoting = await staging.reply("commerce", other, "OK", "wamid.test");
  const before = (await staging.spent()).length;
  for (const named of [phone, null]) assert.equal(await ownerTestDecision(f.db, quoting.message, named), "other");
  assert.equal((await staging.spent()).length, before, "and it costs the test nothing");
}));

test("after the test new reminders work as usual", () => withDb(async (f) => {
  const { staged, left } = await afterTest(f);
  await staged.pass();
  const { reply: review, left: reviewed } = await says(staged, { text: "Remind me in two hours to buy bread" });
  assert.equal(reviewed, true);
  assert.equal(await left({ choiceId: review!.choices![0]!.id }), true);
  const { reply: list } = await says(staged, { text: "Show my reminders" });
  const row = (what: string) => list!.choices!.find((choice) => choice.description?.includes(what))!.id;
  assert.equal(await left({ choiceId: row("bread") }), true);
  assert.equal(await left({ text: "Show my reminders" }), true);
  const { reply: again } = await says(staged, { text: "Show my reminders" });
  assert.equal(await left({ choiceId: again!.choices!.find((choice) => choice.description?.includes("mum"))!.id }), false, "the test's own row");
}));

test("text the database cannot read as JSON is answered after the test", () => withDb(async (f) => {
  const { staged, left } = await afterTest(f);
  await staged.pass();
  assert.equal(await left({ text: "hi \u0000 \ud83d" }), true);
}));

test("a missing price starts the hour too, so ordinary replies come back", () => withDb(async (f) => {
  const staged = await openStaging(f, { cents: null });
  assert.equal(await replies(staged, { text: "Hello" }), false);
  assert.equal(await replies(staged, { text: "Hello" }), false);
  await staged.pass();
  assert.equal(await replies(staged, { text: "Hello" }), true);
  assert.equal(delivered(staged), 1);
}));

test("emptying the setting, or naming somebody else, does not lift the cost limit", () => withDb(async (f) => {
  const { staged, done } = await afterTest(f);
  const other = "+2348019700099";
  const during = await staged.queued();
  for (const named of [null, other]) assert.equal(await ownerTestDecision(f.db, during, named), "refused", "while the test is on");
  assert.equal(await ownerTestDecision(f.db, { ...during, toPhoneNumber: other }, null), "other", "nobody else is held");
  await staged.pass();
  await staged.signed(minutes(0), undefined, { body: done });
  const replay = await staged.queued(minutes(0));
  for (const named of [null, other]) assert.equal(await ownerTestDecision(f.db, replay, named), "refused", "a replayed button");
  await staged.signed(minutes(0), undefined, { body: "Hello" });
  const ordinary = await staged.queued(minutes(0));
  for (const named of [null, other]) assert.equal(await ownerTestDecision(f.db, ordinary, named), "other");
}));

test("after the test a reply that belongs to it still goes while there is room, and is counted", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  await staged.pass();
  const spent = async () => (await f.db.query("SELECT 1 FROM audit_logs WHERE action = 'notification.reminder_test_sent'")).length;
  const last = (await f.db.queryOne<{ provider_reference: string }>("SELECT provider_reference FROM outbox_commands WHERE provider_reference IS NOT NULL LIMIT 1"))!;
  assert.equal(await replies(staged, { text: "ok", quotedMessageId: last.provider_reference }), true);
  assert.equal(await spent(), 3);
  assert.equal(await replies(staged, { text: "ok", quotedMessageId: "wamid.nobody-knows" }), true);
  assert.equal(await spent(), 3, "a quote of something else is ordinary while every message of the test is known");
  await f.db.execute("UPDATE outbox_commands SET provider_reference = NULL WHERE provider_reference = $1", [last.provider_reference]);
  assert.equal(await replies(staged, { text: "ok", quotedMessageId: last.provider_reference }), true);
  assert.equal(await spent(), 4, "it may be the one whose id was never received");
}));

test("after the test, changing its own reminder is still counted", () => withDb(async (f) => {
  const staged = await openStaging(f);
  const review = await staged.signed(minutes(-1), (id) => staged.turn(minutes(-1), id, { text: "Remind me in ten minutes to call my mum." }));
  await staged.signed(minutes(-0.5), (id) => staged.turn(minutes(-0.5), id, { choiceId: review.choices!.find((choice) => choice.title === "Confirm reminder")!.id }));
  await staged.pass();
  const spent = async () => (await f.db.query("SELECT 1 FROM audit_logs WHERE action = 'notification.reminder_test_sent'")).length;
  assert.equal(await spent(), 2);
  assert.equal(await replies(staged, { text: "Change that reminder to five minutes" }), true);
  assert.equal(await spent(), 3);
  assert.equal(await replies(staged, { text: "Show my reminders" }), true);
  assert.equal(await spent(), 3, "a list of reminders is an ordinary reply");
}));

test("a reminder that comes due after the test ended is not sent", () => withDb(async (f) => {
  const staged = await openStaging(f);
  const occurrence = await staged.ask();
  await staged.pass();
  await staged.tick();
  assert.equal(staged.sends.length, 0);
  assert.equal(await staged.counted(), 0);
  assert.deepEqual(await f.status(occurrence), spent);
}));

test("erasing the person gives nothing back", () => withDb(async (f) => {
  const staged = await openStaging(f);
  await staged.ask();
  for (let i = 0; i < 5; i++) await staged.sent();
  await f.db.execute("UPDATE outbox_commands SET canonical_payload_json = '{}', privacy_erased_at = now()");
  await f.db.execute("UPDATE inbox_events SET privacy_erased_at = now(), conversation_key = 'erased:' || id, payload_json = '{}'");
  await staged.signed(minutes(-0.05));
  assert.equal(delivered(staged), 5);
}));

test("a certification on record does not send a reminder whose own check failed, or lift the cost", () => withDb(async (f) => {
  const staged = await openStaging(f, { certified: true });
  const occurrence = await staged.ask();
  // Every check the worker makes passes. Permission goes just before the guard's own.
  const send = staged.guarded.sendMessage.bind(staged.guarded);
  staged.guarded.sendMessage = async (message) => {
    if (message.messageType === "interactive") await setNotificationPurposeConsent(f.db, f.participantId, "task_updates", false);
    return await send(message);
  };
  await staged.tick();
  assert.equal(staged.sends.length, 0);
  assert.deepEqual(await f.status(occurrence), { state: "failed", reasonCode: "send_refused" }, "it never reached WhatsApp");
  for (let i = 0; i < 9; i++) await staged.sent();
  assert.ok(delivered(staged) <= 5);
}));

test("the lease is checked after the last check is read", () => withDb(async (f) => {
  const staged = await ready(f);
  const read = staged.delivery.runtime.sendStillFree!;
  let late = 0;
  staged.delivery.runtime.clock = () => new Date(Date.now() + late).toISOString();
  staged.delivery.runtime.sendStillFree = async (db, intents, at) => {
    const free = await read(db, intents, at);
    late = hour;
    return free;
  };
  const { occurrenceId } = await f.publish();
  await staged.tick();
  assert.equal(staged.sends.length, 0);
  assert.deepEqual(await f.status(occurrenceId), { state: "deferred", reasonCode: "lease_expired_before_send" });
}));

// Each message is stored through the pool, on a connection of its own, while the last check is being read.
for (const stop of ["STOP", "stop task updates"]) {
  for (const applied of [false, true]) {
    test(`${stop} ${applied ? "applied" : "stored"} during the last check prevents transport`, () => withDb(async (f) => {
      await grantReminderPermission(f.db, f.participantId, f.turn());
      await f.inbound();
      const { occurrenceId } = await f.publish();
      const arrive = AsyncResource.bind(async () => {
        await f.receive(stop);
        if (applied) await f.drain();
      });
      const read = f.delivery!.runtime.sendStillFree!;
      let arrived = false;
      f.delivery!.runtime.sendStillFree = async (db, intents, at) => {
        const free = await read(db, intents, at);
        if (!arrived) {
          arrived = true;
          await arrive();
        }
        return free;
      };
      await f.tick();
      assert.equal(arrived, true);
      assert.equal(f.sends.length, 0);
      const later = new Date(Date.now() + 2000).toISOString();
      await f.tick(later);
      await f.tick(later);
      assert.equal((await f.status(occurrenceId))?.state, "suppressed");
      assert.equal(f.sends.length, 0);
    }));
  }
}

test("mismatched item and reminder routes disable reminders without throwing", () => withDb(async f => {
  const provider = { name: "mock" } as WhatsAppProvider;
  const result = composeReminderDelivery(f.db, { APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: true } as RuntimeEnv,
    new Map([[route.routeId, route]]), new Map([[route.routeId, provider]]), { routeId: route.routeId },
    { scope: { routeId: "other" }, runtime: f.delivery!.runtime });
  assert.equal(result, undefined);
}));

/** The local mock, which has no limit, so a reminder that was put back can be tried again. */
async function ready(f: Fixture) {
  await grantReminderPermission(f.db, f.participantId, f.turn());
  await f.inbound();
  return { delivery: f.delivery!, sends: f.sends, tick: f.tick };
}

/** The real last check runs, but its database connection drops the first `times` reads. */
function dropConnection(staged: { delivery: { runtime: NotificationRuntime } }, times: number) {
  const read = staged.delivery.runtime.sendStillFree!;
  const seen = { reads: 0 };
  staged.delivery.runtime.sendStillFree = (db, intents, at, send) => {
    if (++seen.reads > times) return read(db, intents, at, send);
    const broken = Object.create(db) as AppDatabase;
    broken.transaction = async () => { throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" }); };
    return read(broken, intents, at, send);
  };
  return seen;
}

test("one dropped connection during the last cost check does not lose the reminder", () => withDb(async (f) => {
  const staged = await ready(f);
  const seen = dropConnection(staged, 1);
  const { occurrenceId } = await f.publish();
  await staged.tick();
  assert.equal(seen.reads, 2);
  assert.equal(staged.sends.length, 1);
  assert.equal((await f.status(occurrenceId))?.state, "accepted");
  assert.deepEqual(await f.db.query("SELECT state FROM neo_notification_attempts"), [{ state: "accepted" }]);
}));

test("a cost check that stays unreadable sends nothing and is tried again later", () => withDb(async (f) => {
  const staged = await ready(f);
  dropConnection(staged, 3);
  const { occurrenceId } = await f.publish();
  await staged.tick();
  assert.equal(staged.sends.length, 0);
  assert.deepEqual(await f.status(occurrenceId), { state: "deferred", reasonCode: "check_unavailable" });
  await staged.tick();
  assert.equal(staged.sends.length, 0, "not retried at once");
  await staged.tick(new Date(Date.now() + 60_000).toISOString());
  assert.equal(staged.sends.length, 1);
  assert.equal((await f.status(occurrenceId))?.state, "accepted");
}));

for (const [when, drops, committed] of [["several times", 5, false], ["after the write was saved", 1, true]] as const) {
  test(`a connection dropped ${when} while an unsent reminder is put back does not make it an unknown send`, () => withDb(async (f) => {
    const staged = await ready(f);
    const seen = dropConnection(staged, 3);
    const { occurrenceId } = await f.publish();
    // The write that puts the reminder back is the first to lock after the third failed read.
    const lock = f.db.withAdvisoryLock.bind(f.db);
    let dropped = 0;
    f.db.withAdvisoryLock = (async (...args: Parameters<typeof lock>) => {
      if (seen.reads !== 3 || dropped === drops) return await lock(...args);
      dropped += 1;
      if (committed) await lock(...args);
      throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" });
    }) as typeof f.db.withAdvisoryLock;
    await staged.tick();
    assert.equal(dropped, drops);
    assert.equal(staged.sends.length, 0);
    assert.deepEqual(await f.status(occurrenceId), { state: "deferred", reasonCode: "check_unavailable" });
    await staged.tick(new Date(Date.now() + 60_000).toISOString());
    assert.equal(staged.sends.length, 1);
    assert.equal((await f.status(occurrenceId))?.state, "accepted");
  }));
}

test("a STOP check that cannot be read sends nothing and waits before trying again", () => withDb(async (f) => {
  const staged = await ready(f);
  const { occurrenceId } = await f.publish();
  const read = f.db.queryOne.bind(f.db);
  let dropped = false;
  f.db.queryOne = async <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
    if (!dropped && sql.startsWith("SELECT 1 WHERE EXISTS (SELECT 1 FROM neo_notification_ingress")) {
      dropped = true;
      throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" });
    }
    return read<T>(sql, params);
  };
  await staged.tick();
  assert.equal(dropped, true);
  assert.equal(staged.sends.length, 0);
  assert.deepEqual(await f.status(occurrenceId), { state: "deferred", reasonCode: "check_unavailable" });
  await staged.tick();
  assert.equal(staged.sends.length, 0, "not retried at once");
  await staged.tick(new Date(Date.now() + 60_000).toISOString());
  assert.equal(staged.sends.length, 1);
}));
