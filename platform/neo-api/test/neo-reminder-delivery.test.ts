import "./support/block-network";
import type { NotificationRuntime } from "../src/shared/notifications/dispatch";
import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { composeReminderDelivery, type ReminderDeliveryPermission } from "../src/entry/reminder-delivery";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { getOutboxCommand, ProviderResponseError, receiveInboxEvent, runDurableWorkerOnce, TransientProviderError, type OutboxCommand } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import type { NotificationIntent } from "../src/shared/notifications/contract";
import { closeUnknownNotification, dispatchNotification, recordNotificationQueueFailure } from "../src/shared/notifications/dispatch";
import {
  applyNotificationCommand, getNotificationPermission, notificationRouteBinding, parseNotificationCommand, setNotificationPurposeConsent, recordNotificationIngress,
  setNotificationPause, setNotificationPreferences, syncNotificationInbox,
} from "../src/shared/notifications/preferences";
import { cancelReminderNotifications, grantReminderPermission, reminderDeliveryStatus } from "../src/shared/notifications/reminders";
import { eraseParticipantNotifications, publishNotificationIntent } from "../src/shared/notifications/store";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../src/shared/notifications/templates";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";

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
    new Map(), options.permission ?? { routeId: route.routeId });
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

test("a deployment without a current no-charge confirmation composes nothing that can send", () => withDb(async (f) => {
  const env = {
    APP_ENV: "staging", PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-fixture", NEO_TASK_WAKE_PRODUCTION_ENABLED: true, MOCK_WHATSAPP_PROVIDER: false, STAGING_OPEN_ACCESS_ENABLED: false,
    STAGING_ALLOWED_RECIPIENT_PHONES: [phone], CLOSED_BETA_PHONE_NUMBERS: [phone],
    META_WHATSAPP_PHONE_NUMBER_ID: route.addressId, META_WHATSAPP_BUSINESS_ACCOUNT_ID: route.accountId,
  } as RuntimeEnv;
  const staging = defineChannelRoute({ ...route, environment: "staging" });
  const provider = { name: "meta" } as WhatsAppProvider;
  const target = { provider: "meta", capability: "whatsapp", environment: "staging-fixture",
    adapterVersion: "fixture", callbackUrl: "https://example.invalid/webhooks/whatsapp",
    credentialVersion: route.operationalProfile.credentialVersion } as const;
  const compose = (zeroCharge?: ReminderDeliveryPermission["zeroCharge"], overrides: Partial<RuntimeEnv> = {}) => composeReminderDelivery(
    f.db, { ...env, ...overrides }, new Map([[route.routeId, staging]]), new Map([[route.routeId, provider]]),
    new Map([[route.routeId, target]]), { routeId: route.routeId, zeroCharge });
  const now = Date.now();
  const good = { use: "due_reminder_service_message" as const, routeId: route.routeId, addressId: route.addressId, accountId: route.accountId, verifiedAt: new Date(now - hour).toISOString(), expiresAt: new Date(now + 24 * hour).toISOString() };
  assert.equal(compose(undefined), undefined);
  assert.equal(compose({ ...good, accountId: "other" }), undefined);
  // The check covers one use on one number of one route, and nothing else.
  assert.equal(compose({ ...good, routeId: "other" }), undefined);
  assert.equal(compose({ ...good, addressId: "other" }), undefined);
  assert.equal(compose({ ...good, use: "item_match" as never }), undefined);
  assert.equal(compose({ ...good, verifiedAt: new Date(now + hour).toISOString() }), undefined);
  assert.equal(compose({ ...good, expiresAt: new Date(now - 1).toISOString() }), undefined);
  assert.equal(compose({ ...good, expiresAt: new Date(now + 30 * 24 * hour).toISOString() }), undefined);
  // Tester lists and open access no longer decide who may be reminded.
  const unlisted = { STAGING_OPEN_ACCESS_ENABLED: true, STAGING_ALLOWED_RECIPIENT_PHONES: undefined, CLOSED_BETA_PHONE_NUMBERS: [] };
  assert.ok(compose(good, unlisted));
  assert.equal(compose(undefined, unlisted), undefined);
  assert.equal(compose(good, { NEO_TASK_WAKE_PRODUCTION_ENABLED: false }), undefined);
  assert.equal(compose(good, { NEO_TASK_WAKE_PRODUCTION_ENABLED: undefined }), undefined);
  const composed = compose(good)!;
  const reminder = [{ eventType: "reminder" } as NotificationIntent];
  assert.equal(composed.runtime.stillAuthorised?.(reminder, new Date(now).toISOString()), true);
  assert.equal(composed.runtime.stillAuthorised?.(reminder, good.expiresAt), false);
  assert.deepEqual(composed.scope, { routeId: route.routeId, reminders: true, items: false });
  // Paid templates are never chosen for a staging reminder.
  assert.equal(composed.runtime.sessionOnly?.({ eventType: "reminder" } as NotificationIntent), true);
  // Without provider certification this person still cannot be promised anything.
  assert.equal(await composed.available(staging, phone), false);
  const { recordProviderCertification, requiredCertificationChecks } = await import("../src/shared/provider-certification");
  const at = new Date(now).toISOString();
  const certify = (expiresAt: string) => recordProviderCertification(f.db, {
    actor: { actorType: "system", actorId: "fixture" }, target, idempotencyKey: randomUUID(),
    startedAt: at, completedAt: at, expiresAt,
    checks: requiredCertificationChecks("whatsapp").map(name => ({ name, status: "passed", observedAt: at, evidence: { drill: name } })),
  });
  const due = new Date(now + 120000).toISOString();
  const earlier = new Date(now + 60000).toISOString();
  await certify(due);
  const budget = (estimatedMinor: number | null) => f.db.transaction(tx => composed.runtime.hasBudget!(tx,
    [{ eventType: "reminder", participantId: f.participantId, routeId: route.routeId } as NotificationIntent],
    { estimatedMinor, currency: "NGN" }, at));
  assert.equal(await budget(null), false);
  assert.equal(await budget(7), false);
  assert.equal(await composed.available(staging, phone, earlier), false);
  await f.db.execute(
    `INSERT INTO neo_cost_rates (id, provider, product, model, operation, market, category, unit, currency, effective_at,
       tiers, monthly_free_units, source_url, verified_on, confidence, expires_at)
     VALUES ($1,'meta','whatsapp','','send','NG','service','message','NGN',$2,$3::jsonb,0,
       'https://pricing.example.test/rates',$4,'verified',$5)`,
    [randomUUID(), at, JSON.stringify([{ from: "0", minorPerUnit: "0" }]), at.slice(0, 10), new Date(now + 300000).toISOString()]);
  assert.equal(await composed.available(staging, phone, due), false,
    "The route certification must still be valid when the reminder is due");
  await certify(new Date(now + hour).toISOString());
  assert.equal(await composed.available(staging, phone, due), true);
  assert.equal(await budget(0), true);
  assert.equal(await composed.available(staging, phone, new Date(now + 360000).toISOString()), false);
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

test("any positive rate is refused, and the check is read again at the send", () => withDb(async (f) => {
  const runtime = f.delivery!.runtime;
  const intents = [{ eventType: "reminder", participantId: f.participantId, routeId: route.routeId } as NotificationIntent];
  const now = new Date().toISOString();
  const budget = (estimatedMinor: number | null) => f.db.transaction((tx) => runtime.hasBudget!(tx, intents, { estimatedMinor, currency: "NGN" }, now));
  assert.equal(await budget(null), true);
  assert.equal(await budget(0), true);
  assert.equal(await budget(7), false);
  await grantReminderPermission(f.db, f.participantId, f.turn());
  await f.inbound();
  const { occurrenceId } = await f.publish();
  runtime.stillAuthorised = () => false;
  await f.tick();
  assert.equal(f.sends.length, 0);
  assert.deepEqual(await f.status(occurrenceId), { state: "deferred", reasonCode: "policy_changed" });
}));

/** A certified staging composition with a sourced zero service rate, sending to a stub. */
async function pricedStaging(f: Fixture, budget?: ReminderDeliveryPermission["budget"], failure: boolean | "429" = false) {
  const staging = defineChannelRoute({ ...route, environment: "staging" });
  const target = { environment: "staging-fixture", provider: "meta" as const, capability: "whatsapp" as const,
    adapterVersion: "test", callbackUrl: "https://example.invalid/webhooks/whatsapp",
    credentialVersion: route.operationalProfile.credentialVersion };
  const now = Date.now();
  const at = new Date(now).toISOString();
  const { recordProviderCertification, requiredCertificationChecks } = await import("../src/shared/provider-certification");
  await recordProviderCertification(f.db, {
    actor: { actorType: "system", actorId: "fixture" }, target, idempotencyKey: randomUUID(),
    startedAt: at, completedAt: at, expiresAt: new Date(now + hour).toISOString(),
    checks: requiredCertificationChecks("whatsapp").map(name => ({ name, status: "passed", observedAt: at, evidence: { drill: name } })),
  });
  const rate = (minorPerUnit: string, effectiveAt: string) => f.db.execute(
    `INSERT INTO neo_cost_rates (id, provider, product, model, operation, market, category, unit, currency, effective_at,
       tiers, monthly_free_units, source_url, verified_on, confidence, expires_at)
     VALUES ($1,'meta','whatsapp','','send','NG','service','message','NGN',$2,$3::jsonb,0,
       'https://pricing.example.test/rates',$4,'verified',$5)`,
    [randomUUID(), effectiveAt, JSON.stringify([{ from: "0", minorPerUnit }]), at.slice(0, 10), new Date(now + hour).toISOString()]);
  await rate(budget ? "7" : "0", new Date(now - hour).toISOString());
  const sends: unknown[] = [];
  const provider = { name: "meta", async sendMessage(message: unknown) {
    sends.push(message);
    if (failure === "429" && sends.length === 1) throw new ProviderResponseError("Rate limited", {}, 429);
    if (failure === true) throw new Error("No reply");
    return { providerMessageId: `wamid.${randomUUID()}` };
  } } as unknown as WhatsAppProvider;
  const delivery = composeReminderDelivery(f.db, {
    APP_ENV: "staging", PROVIDER_CERTIFICATION_ENVIRONMENT: target.environment, MOCK_WHATSAPP_PROVIDER: false, NEO_TASK_WAKE_PRODUCTION_ENABLED: true,
    STAGING_OPEN_ACCESS_ENABLED: true, NEO_WHATSAPP_ACCOUNT_TIMEZONE: "Africa/Lagos",
    META_WHATSAPP_PHONE_NUMBER_ID: route.addressId, META_WHATSAPP_BUSINESS_ACCOUNT_ID: route.accountId,
  } as RuntimeEnv, new Map([[route.routeId, staging]]), new Map([[route.routeId, provider]]), new Map([[route.routeId, target]]),
  { routeId: route.routeId, budget, zeroCharge: budget ? undefined : { use: "due_reminder_service_message", routeId: route.routeId, addressId: route.addressId,
    accountId: route.accountId, verifiedAt: new Date(now - hour).toISOString(), expiresAt: new Date(now + 24 * hour).toISOString() } })!;
  await f.db.execute(
    `INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1, $2, $3, $4)`,
    [f.participantId, route.routeId, notificationRouteBinding(staging), at]);
  await grantReminderPermission(f.db, f.participantId, f.turn());
  const tick = (now?: string) => runDurableWorkerOnce(f.db, {
    inbox: () => ({}), notificationsEnabled: delivery.scope,
    outbox: (command) => dispatchNotification(f.db, command, delivery.runtime),
  }, { now });
  /** As the live worker: a failed command is recorded before the error is reported. */
  const live = (now?: string, record = (command: OutboxCommand) => recordNotificationQueueFailure(f.db, command, command.updatedAt)) => runDurableWorkerOnce(f.db, {
    inbox: () => ({}), notificationsEnabled: delivery.scope,
    outbox: (command) => dispatchNotification(f.db, command, delivery.runtime),
    afterOutboxFailure: record,
  }, { now });
  return { delivery, sends, rate, tick, live, staging };
}

/** Runs `change` as the attempt is reserved: after the send was prepared and priced, before transport. */
function whenReserving(f: Fixture, change: (execute: AppDatabase["execute"]) => Promise<unknown>) {
  const execute = f.db.execute.bind(f.db);
  let changed = false;
  f.db.execute = async (sql, params) => {
    if (!changed && sql.includes("INSERT INTO neo_notification_attempts")) {
      changed = true;
      await change(execute);
    }
    return execute(sql, params);
  };
  return () => changed;
}

test("an unchanged zero rate lets the staging reminder go", () => withDb(async (f) => {
  const staged = await pricedStaging(f);
  const { occurrenceId } = await f.publish();
  await staged.tick();
  assert.equal(staged.sends.length, 1);
  assert.equal((await f.status(occurrenceId))?.state, "accepted");
}));

for (const [name, change] of [
  ["turns positive", (staged: Awaited<ReturnType<typeof pricedStaging>>) => () => staged.rate("7", new Date(Date.now() - 1000).toISOString())],
  ["is no longer known", () => async (execute: AppDatabase["execute"]) => {
    // Rate records are append-only in the application, so the test lifts that guard to take this one away.
    await execute("ALTER TABLE neo_cost_rates DISABLE TRIGGER USER");
    await execute("DELETE FROM neo_cost_rates");
  }],
  ["cannot be read", () => (execute: AppDatabase["execute"]) => execute("ALTER TABLE neo_cost_rates RENAME TO neo_cost_rates_gone")],
] as const) {
  test(`a service rate that ${name} before transport stops the reminder`, () => withDb(async (f) => {
    const staged = await pricedStaging(f);
    const { occurrenceId } = await f.publish();
    const changed = whenReserving(f, change(staged));
    await staged.tick();
    await staged.tick();
    assert.equal(changed(), true);
    assert.equal(staged.sends.length, 0);
    assert.deepEqual(await f.status(occurrenceId), { state: "held", reasonCode: "budget_unavailable" });
    assert.deepEqual(await f.db.query("SELECT state FROM neo_notification_attempts"), [{ state: "rejected" }]);
  }));
}

test("a publisher estimate of zero does not stand in for the current rate", () => withDb(async (f) => {
  const staged = await pricedStaging(f);
  await staged.rate("7", new Date(Date.now() - 1000).toISOString());
  const { occurrenceId } = await f.publish({ cost: { estimatedMinor: 0, currency: "NGN" } });
  await staged.tick();
  assert.equal(staged.sends.length, 0);
  assert.deepEqual(await f.status(occurrenceId), { state: "held", reasonCode: "budget_unavailable" });
}));

test("the lease is checked after the rate is read", () => withDb(async (f) => {
  const staged = await pricedStaging(f);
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

// Each message is stored through the pool, on a connection of its own, while the rate is being read.
for (const stop of ["STOP", "stop task updates"]) {
  for (const applied of [false, true]) {
    test(`${stop} ${applied ? "applied" : "stored"} during the last rate read prevents transport`, () => withDb(async (f) => {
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

test("on public staging a person on no list still needs their own permission", () => withDb(async (f) => {
  const staged = await pricedStaging(f);
  await setNotificationPurposeConsent(f.db, f.participantId, "task_updates", false);
  const { occurrenceId } = await f.publish();
  await staged.tick();
  assert.equal(staged.sends.length, 0);
  assert.deepEqual(await f.status(occurrenceId), { state: "suppressed", reasonCode: "consent_required" });
}));

async function paidReminder(f: Fixture, failure: boolean | "429" = false, ttl = hour) {
  const { createNeoWorkspace } = await import("../src/neo-core/workspaces");
  const { recordReminderBudget, reminderBudgetPermission, revokeReminderBudget } = await import("../src/entry/item-alert-budget");
  const payer = await createNeoWorkspace(f.db, { actorUserId: f.participantId, name: "Reminder payer", environment: "staging" });
  const approval = {
    reference: "test-reminders", approvedByUserId: f.participantId, payerWorkspaceId: payer.id,
    environment: "staging" as const, routeId: route.routeId, routeBinding: notificationRouteBinding({ ...route, environment: "staging" }),
    categories: ["service"] as const, period: "day" as const, capMinor: 7, effectiveAt: new Date(Date.now() - hour).toISOString(),
    expiresAt: new Date(Date.now() + ttl).toISOString(),
  };
  const budget = reminderBudgetPermission(approval);
  const staged = await pricedStaging(f, budget, failure);
  const holds = () => f.db.query<{ amount: number; released: string | null; open: boolean }>(
    "SELECT reserved_ngn_minor::int AS amount, release_reason AS released, settled_at IS NULL AS open FROM neo_cost_reservations WHERE workspace_id=$1", [payer.id]);
  assert.equal(await staged.delivery.available(staged.staging, phone), false, "configuration alone does not approve spending");
  assert.equal(await recordReminderBudget(f.db, approval), true);
  assert.equal(await staged.delivery.available(staged.staging, phone), true);
  assert.deepEqual(await holds(), [], "preview spends nothing");
  return { ...staged, holds, revoke: () => revokeReminderBudget(f.db, approval, f.participantId) };
}

for (const timeout of [false, true]) {
  test("a paid reminder keeps its one hold after " + (timeout ? "a lost reply" : "acceptance"), () => withDb(async f => {
    const staged = await paidReminder(f, timeout);
    const runtime = staged.delivery.runtime;
    const reserve = runtime.reserve!;
    let replayed = false;
    runtime.reserve = async (tx, send) => {
      if (!await reserve(tx, send)) return false;
      replayed = await reserve(tx, send);
      return replayed;
    };
    const { occurrenceId } = await f.publish();
    await staged.tick();
    assert.equal(replayed, true);
    assert.equal((await f.status(occurrenceId))?.state, timeout ? "unknown" : "accepted");
    await staged.tick(new Date(Date.now() + 120_000).toISOString());
    await f.publish();
    await staged.tick();
    assert.equal(staged.sends.length, 1);
    assert.deepEqual(await staged.holds(), [{ amount: 7, released: null, open: true }]);
  }));
}

for (const change of ["higher rate", "zero rate", "revocation", "STOP", "unknown price", "expiry"]) {
  test("a paid reminder releases an unused hold after " + change, () => withDb(async f => {
    const staged = await paidReminder(f, false, change === "expiry" ? 10_000 : hour);
    const runtime = staged.delivery.runtime;
    const check = runtime.sendStillFree!;
    let checked: boolean | undefined;
    let elapsed = 0;
    runtime.clock = () => new Date(Date.now() + elapsed).toISOString();
    runtime.sendStillFree = async (...args) => {
      assert.deepEqual(await staged.holds(), [{ amount: 7, released: null, open: true }]);
      if (change === "zero rate") await staged.rate("0", new Date(Date.now() - 1000).toISOString());
      if (change === "higher rate") await staged.rate("8", new Date(Date.now() - 1000).toISOString());
      if (change === "unknown price") await f.db.execute("ALTER TABLE neo_cost_rates RENAME TO missing_rates");
      if (change === "revocation") assert.equal(await staged.revoke(), true);
      if (change === "STOP") await f.receive("STOP");
      checked = await check(...args);
      if (change === "expiry") elapsed = 15_000;
      return checked;
    };
    await f.publish();
    await staged.tick();
    assert.equal(checked, change === "STOP" || change === "expiry");
    assert.equal(staged.sends.length, 0);
    assert.deepEqual(await staged.holds(), [{ amount: 7, released: "not_sent", open: false }]);
  }));
}

test("paid approval cannot replace zero proof at preview or preparation", () => withDb(async f => {
  const staged = await paidReminder(f);
  await staged.rate("0", new Date(Date.now() - 1000).toISOString());
  const offered = await staged.delivery.available(staged.staging, phone);
  const { occurrenceId } = await f.publish();
  await staged.tick();
  assert.deepEqual([offered, staged.sends.length, await staged.holds()], [false, 0, []]);
  assert.equal((await f.status(occurrenceId))?.reasonCode, "budget_unavailable");
}));

test("paid approval cannot reserve zero without zero proof", () => withDb(async f => {
  const { delivery, staging, holds } = await paidReminder(f);
  const intents = [{ eventType: "reminder", participantId: f.participantId, routeId: route.routeId } as NotificationIntent];
  assert.equal(await f.db.transaction(tx => delivery.runtime.reserve!(tx, {
    deliveryId: randomUUID(), attemptId: randomUUID(), intents, estimatedMinor: 0, at: new Date().toISOString(),
    category: "service", routeId: route.routeId, routeBinding: notificationRouteBinding(staging), provider: "meta", environment: "staging",
  })), false);
  assert.deepEqual(await holds(), []);
}));

test("mismatched item and reminder routes disable reminders without throwing", () => withDb(async f => {
  const provider = { name: "mock" } as WhatsAppProvider;
  const result = composeReminderDelivery(f.db, { APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: true } as RuntimeEnv,
    new Map([[route.routeId, route]]), new Map([[route.routeId, provider]]), new Map(), { routeId: route.routeId },
    { scope: { routeId: "other" }, runtime: f.delivery!.runtime });
  assert.equal(result, undefined);
}));

test("a paid reminder retries a definitive 429 once under a one-send cap", () => withDb(async f => {
  const staged = await paidReminder(f, "429");
  const occurrence = await f.publish();
  const attempts = () => f.db.query(
    `SELECT a.state, r.reserved_ngn_minor::int AS amount, r.settled_at IS NULL AS open, e.ngn_minor::int AS settled
     FROM neo_notification_attempts a
     JOIN neo_cost_reservations r ON r.attempt_id=a.id AND r.source_operation_id=a.delivery_id
     LEFT JOIN neo_cost_events e ON e.id=r.settled_event_id ORDER BY a.started_at`);
  await staged.tick();
  assert.equal(staged.sends.length, 1);
  assert.equal((await f.status(occurrence.occurrenceId))?.state, "deferred");
  const rejected = { state: "rejected", amount: 7, open: false, settled: 0 };
  assert.deepEqual(await attempts(), [rejected]);

  const later = new Date(Date.now() + 120_000).toISOString();
  staged.delivery.runtime.clock = () => later;
  await staged.tick(later);
  assert.equal((await f.status(occurrence.occurrenceId))?.state, "accepted");
  await staged.tick(new Date(Date.parse(later) + 120_000).toISOString());
  assert.equal(staged.sends.length, 2);
  assert.deepEqual(await attempts(), [rejected, { state: "accepted", amount: 7, open: true, settled: null }]);
}));

/** Meta's signed "delivered" receipt for the only attempt, as the webhook receives it. Runs outside any transaction of its caller. */
async function signedReceipt(f: Fixture, staged: Awaited<ReturnType<typeof pricedStaging>>, type = "regular", billable = true, attemptId?: string) {
  const { createHmac } = await import("node:crypto");
  const { createChannelRouteDirectory } = await import("../src/shared/platform/channel-routing");
  const { receiveWhatsAppCallback } = await import("../src/shared/provider-runtime");
  const { createMetaWhatsAppProvider } = await import("../src/shared/whatsapp-provider");
  const secret = "reminder-receipt-test-secret";
  return AsyncResource.bind(async () => {
    const attempt = attemptId ? { id: attemptId, reference: null } : (await f.db.queryOne<{ id: string; reference: string | null }>(
      "SELECT id, provider_reference AS reference FROM neo_notification_attempts"))!;
    const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: route.accountId, changes: [{ field: "messages", value: {
      messaging_product: "whatsapp", metadata: { display_phone_number: "2348000000000", phone_number_id: route.addressId },
      statuses: [{ id: attempt.reference ?? "wamid.receipt", status: "delivered", timestamp: String(Math.floor(Date.now() / 1000)),
        recipient_id: phone.slice(1), biz_opaque_callback_data: `neo-notification:${attempt.id}`,
        pricing: { pricing_model: "PMP", type, category: "service", billable } }] } }] }] });
    await receiveWhatsAppCallback(f.db, {
      provider: createMetaWhatsAppProvider({ appSecret: secret, accessToken: "token", phoneNumberId: route.addressId }),
      rawBody, channelRoutes: createChannelRouteDirectory(staged.staging), environment: "staging",
      signature: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"), whatsappAccountTimeZone: "Africa/Lagos",
    });
  });
}

for (const [kind, type, billable, settled] of [["free", "free_customer_service", false, 0], ["charged", "regular", true, 7]] as const) {
  test(`a ${kind} signed receipt settles the paid reminder's hold`, () => withDb(async f => {
    const staged = await paidReminder(f);
    const { occurrenceId } = await f.publish();
    await staged.tick();
    const money = () => f.db.query(`SELECT r.settled_at IS NULL AS open, e.ngn_minor::int AS settled
      FROM neo_cost_reservations r LEFT JOIN neo_cost_events e ON e.id=r.settled_event_id`);
    assert.deepEqual(await money(), [{ open: true, settled: null }]);
    await (await signedReceipt(f, staged, type, billable))();
    assert.deepEqual(await money(), [{ open: false, settled }]);
    assert.equal((await f.status(occurrenceId))?.state, "delivered");
    assert.equal(staged.sends.length, 1);
  }));
}

/** The real cost check runs, but its database connection drops the first `times` reads. */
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
  const staged = await pricedStaging(f);
  const seen = dropConnection(staged, 1);
  const { occurrenceId } = await f.publish();
  await staged.tick();
  assert.equal(seen.reads, 2);
  assert.equal(staged.sends.length, 1);
  assert.equal((await f.status(occurrenceId))?.state, "accepted");
  assert.deepEqual(await f.db.query("SELECT state FROM neo_notification_attempts"), [{ state: "accepted" }]);
}));

test("a paid reminder rides out a dropped connection on the same hold", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  dropConnection(staged, 2);
  await f.publish();
  await staged.tick();
  assert.equal(staged.sends.length, 1);
  assert.deepEqual(await staged.holds(), [{ amount: 7, released: null, open: true }]);
}));

test("a cost check that stays unreadable sends nothing and is tried again later", () => withDb(async (f) => {
  const staged = await pricedStaging(f);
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
    const staged = await pricedStaging(f);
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

const HANDOVER = "UPDATE neo_notification_attempts SET handoff = 'sending'";
type Paid = Awaited<ReturnType<typeof paidReminder>>;
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();
const droppedConnection = () => Object.assign(new Error("Connection terminated unexpectedly"), { code: "57P01" });

/** Runs `step` once in place of the statement that records the handover. `save` runs that statement. */
function atHandover(f: Fixture, step: (save: () => Promise<unknown>) => Promise<unknown>) {
  const read = f.db.queryOne.bind(f.db);
  let reached = false;
  f.db.queryOne = (async (sql: string, params?: unknown[]) => {
    if (reached || !sql.startsWith(HANDOVER)) return await read(sql, params);
    reached = true;
    return await step(() => read(sql, params));
  }) as typeof f.db.queryOne;
  return () => reached;
}

/** A worker that dies at the last cost check: the attempt and its hold are saved, and nothing was handed over. */
async function diesBeforeHandover(staged: Paid) {
  const check = staged.delivery.runtime.sendStillFree;
  await new Promise<void>((died) => {
    staged.delivery.runtime.sendStillFree = () => { died(); return new Promise(() => undefined); };
    void staged.tick();
  });
  staged.delivery.runtime.sendStillFree = check;
}

/** The notice goes once, on a second attempt, and only that attempt counts towards limits and the budget of one send. */
async function goesOnceLater(f: Fixture, staged: Paid, occurrenceId: string) {
  assert.equal(staged.sends.length, 0, "nothing was handed to the provider");
  assert.deepEqual(await f.status(occurrenceId), { state: "deferred", reasonCode: "check_unavailable" });
  assert.deepEqual(await staged.holds(), [{ amount: 7, released: "not_sent", open: false }]);
  assert.deepEqual(await f.db.query(`SELECT extract(epoch FROM next_attempt_at::timestamptz - updated_at::timestamptz)::float8 AS wait
    FROM outbox_commands WHERE command_type = 'neo_notification'`), [{ wait: 30 }], "waits 30 seconds");
  await staged.tick();
  assert.equal(staged.sends.length, 0, "not retried at once");
  for (const ms of [240_000, 360_000]) await staged.tick(ahead(ms));
  assert.equal(staged.sends.length, 1);
  assert.equal((await f.status(occurrenceId))?.state, "accepted");
  const attempts = await f.db.query<{ state: string; claim: string }>("SELECT state, claim FROM neo_notification_attempts ORDER BY started_at");
  assert.deepEqual(attempts.map((attempt) => attempt.state), ["rejected", "accepted"]);
  assert.notEqual(attempts[0]!.claim, attempts[1]!.claim);
  assert.deepEqual((await staged.holds()).filter((hold) => hold.open), [{ amount: 7, released: null, open: true }]);
}

/** The notice may have gone out: it stays unknown with its money held, and no later worker sends it. */
async function staysUnknown(f: Fixture, staged: Paid, occurrenceId: string, sends: number) {
  for (const ms of [120_000, 240_000, 360_000]) await staged.tick(ahead(ms));
  assert.equal(staged.sends.length, sends);
  assert.deepEqual(await f.status(occurrenceId), { state: "unknown", reasonCode: "provider_outcome_unknown" });
  assert.deepEqual(await staged.holds(), [{ amount: 7, released: null, open: true }]);
  assert.deepEqual(await f.db.query("SELECT status FROM outbox_commands WHERE command_type = 'neo_notification'"), [{ status: "reconciling" }]);
}

test("a paid reminder goes once after the database stayed away past every try to put it back", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  const { occurrenceId } = await f.publish();
  const seen = dropConnection(staged, 3);
  const lock = f.db.withAdvisoryLock.bind(f.db);
  let dropped = 0;
  f.db.withAdvisoryLock = (async (...args: Parameters<typeof lock>) => {
    if (seen.reads < 3) return await lock(...args);
    dropped += 1;
    throw droppedConnection();
  }) as typeof f.db.withAdvisoryLock;
  await staged.live();
  f.db.withAdvisoryLock = lock;
  assert.equal(dropped, 20, "every try to put it back was used");
  await goesOnceLater(f, staged, occurrenceId);
}));

test("a paid reminder goes once after its worker died before the handover", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  const { occurrenceId } = await f.publish();
  await diesBeforeHandover(staged);
  await staged.tick(ahead(120_000));
  await goesOnceLater(f, staged, occurrenceId);
}));

test("a worker whose notice was taken back cannot hand it over, and it goes once later", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  const { occurrenceId } = await f.publish();
  let handed: unknown;
  const reached = atHandover(f, async (save) => {
    await staged.tick(ahead(120_000));
    return handed = await save();
  });
  await staged.tick();
  assert.equal(reached(), true);
  assert.equal(handed, undefined);
  await goesOnceLater(f, staged, occurrenceId);
}));

test("a notice handed over first is not taken back by the next worker", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  const { occurrenceId } = await f.publish();
  atHandover(f, async (save) => {
    const handed = await save();
    await staged.tick(ahead(120_000));
    return handed;
  });
  await staged.tick();
  await staysUnknown(f, staged, occurrenceId, 1);
}));

for (const lease of ["taken by another worker", "over"] as const) {
  test(`a handover is refused once the lease is ${lease}`, () => withDb(async (f) => {
    const staged = await paidReminder(f);
    const { occurrenceId } = await f.publish();
    const { runtime } = staged.delivery;
    const check = runtime.sendStillFree!;
    let late = 0;
    runtime.clock = () => ahead(late);
    if (lease === "over") runtime.sendStillFree = async (...args) => {
      const free = await check(...args);
      late = 31_000;
      return free;
    };
    let handed: unknown = "not reached";
    atHandover(f, async (save) => {
      if (lease !== "over") await f.db.execute("UPDATE outbox_commands SET lease_owner = 'another' WHERE command_type = 'neo_notification'");
      return handed = await save();
    });
    await staged.tick();
    assert.equal(handed, undefined);
    assert.equal(staged.sends.length, 0);
    const [attempt] = await f.db.query("SELECT state, handoff FROM neo_notification_attempts");
    assert.deepEqual(attempt, { state: lease === "over" ? "rejected" : "started", handoff: "pending" });
    runtime.sendStillFree = check;
    late = 0;
    for (const ms of [120_000, 240_000, 360_000]) await staged.tick(ahead(ms));
    assert.equal(staged.sends.length, 1);
    assert.equal((await f.status(occurrenceId))?.state, "accepted");
  }));
}

test("a handover whose reply was lost sends nothing and is never tried again", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  const { occurrenceId } = await f.publish();
  const reached = atHandover(f, async (save) => {
    await save();
    throw droppedConnection();
  });
  await staged.live();
  assert.equal(reached(), true);
  await staysUnknown(f, staged, occurrenceId, 0);
}));

test("a worker that died after the handover leaves the notice unknown, and it is never sent again", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  const { occurrenceId } = await f.publish();
  await new Promise<void>((died) => {
    atHandover(f, async (save) => {
      await save();
      died();
      return await new Promise(() => undefined);
    });
    void staged.tick();
  });
  await staysUnknown(f, staged, occurrenceId, 0);
}));

test("an attempt from a version that did not record the handover stays unknown", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  const { occurrenceId } = await f.publish();
  await diesBeforeHandover(staged);
  await f.db.execute("UPDATE neo_notification_attempts SET handoff = NULL");
  await staysUnknown(f, staged, occurrenceId, 0);
}));

for (const [change, apply, reasonCode] of [
  ["STOP", (f: Fixture) => f.receive("STOP"), "opted_out"],
  ["withdrawn consent", (f: Fixture) => setNotificationPurposeConsent(f.db, f.participantId, "task_updates", false), "consent_required"],
  ["expiry", async (_f: Fixture, staged: Paid) => { staged.delivery.runtime.clock = () => ahead(13 * hour); }, "expired"],
] as const) {
  test(`a notice taken back is not sent after ${change}`, () => withDb(async (f) => {
    const staged = await paidReminder(f);
    const { occurrenceId } = await f.publish();
    await diesBeforeHandover(staged);
    await staged.tick(ahead(120_000));
    assert.equal((await f.status(occurrenceId))?.state, "deferred");
    await apply(f, staged);
    for (const ms of [0, 1000, 2000]) await staged.tick(ahead(14 * hour + ms));
    assert.equal(staged.sends.length, 0);
    assert.deepEqual(await f.status(occurrenceId), { state: "suppressed", reasonCode });
    assert.deepEqual(await staged.holds(), [{ amount: 7, released: "not_sent", open: false }]);
  }));
}

for (const found of ["by the next worker", "as its own worker fails"] as const) {
  test(`a notice with no tries left, found ${found}, fails with no money held`, () => withDb(async (f) => {
    const staged = await paidReminder(f);
    const { occurrenceId } = await f.publish();
    if (found === "by the next worker") {
      await diesBeforeHandover(staged);
      await f.db.execute("UPDATE outbox_commands SET attempts = max_attempts WHERE command_type = 'neo_notification'");
      await staged.live(ahead(120_000));
    } else {
      const seen = dropConnection(staged, 3);
      const lock = f.db.withAdvisoryLock.bind(f.db);
      f.db.withAdvisoryLock = (async (...args: Parameters<typeof lock>) => {
        if (seen.reads < 3) return await lock(...args);
        throw new Error("Fixture failure that is not retried");
      }) as typeof f.db.withAdvisoryLock;
      await staged.live();
      f.db.withAdvisoryLock = lock;
    }
    for (const ms of [240_000, 360_000]) await staged.tick(ahead(ms));
    assert.equal(staged.sends.length, 0);
    assert.deepEqual(await f.status(occurrenceId), { state: "failed", reasonCode: "dispatch_error" });
    assert.deepEqual(await staged.holds(), [{ amount: 7, released: "not_sent", open: false }]);
    assert.deepEqual(await f.db.query("SELECT status FROM outbox_commands WHERE command_type = 'neo_notification'"), [{ status: "dead_letter" }]);
  }));
}

/** The last cost check stays unreadable, and putting the notice back fails too, so its worker reports a failed command. */
function cannotPutBack(f: Fixture, staged: Paid) {
  const seen = dropConnection(staged, 3);
  const lock = f.db.withAdvisoryLock.bind(f.db);
  let failed = false;
  f.db.withAdvisoryLock = (async (...args: Parameters<typeof lock>) => {
    if (failed || seen.reads < 3) return await lock(...args);
    failed = true;
    throw new TransientProviderError("Fixture failure to put the notice back");
  }) as typeof f.db.withAdvisoryLock;
}

test("a worker that dies while it records its last failure leaves no money held", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  const { occurrenceId } = await f.publish();
  await f.db.execute("UPDATE outbox_commands SET attempts = max_attempts - 1 WHERE command_type = 'neo_notification'");
  cannotPutBack(f, staged);
  await assert.rejects(staged.live(undefined, async () => { throw droppedConnection(); }), /Connection terminated/);
  await staged.live(ahead(120_000));
  assert.equal(staged.sends.length, 0);
  assert.deepEqual(await f.status(occurrenceId), { state: "failed", reasonCode: "dispatch_error" });
  assert.deepEqual(await staged.holds(), [{ amount: 7, released: "not_sent", open: false }]);
}));

test("another worker that looks for work while a failure is recorded does not lose the notice", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  const { occurrenceId } = await f.publish();
  cannotPutBack(f, staged);
  const execute = f.db.execute.bind(f.db);
  const other = AsyncResource.bind(() => staged.tick(ahead(120_000)));
  let looked = false;
  f.db.execute = async (sql, params) => {
    if (!looked && sql.startsWith("UPDATE neo_notification_attempts SET state = 'rejected'")) {
      looked = true;
      await other();
    }
    return await execute(sql, params);
  };
  await staged.live();
  assert.equal(looked, true);
  await goesOnceLater(f, staged, occurrenceId);
}));

for (const when of ["before the failure is recorded", "while the failure reads the attempt", "between two tries to record the send"] as const) {
  test(`a receipt that arrives ${when} is not overwritten`, () => withDb(async (f) => {
    const staged = await paidReminder(f);
    const { occurrenceId } = await f.publish();
    const receipt = await signedReceipt(f, staged);
    const lock = f.db.withAdvisoryLock.bind(f.db);
    let receiving: Promise<unknown> | undefined;
    let failures = 0;
    // Recording the outcome takes the participant lock. It fails after the send, twice unless the receipt comes in between.
    f.db.withAdvisoryLock = (async (...args: Parameters<typeof lock>) => {
      if (!staged.sends.length || receiving || failures === (when.startsWith("between") ? 1 : 2)) return await lock(...args);
      failures += 1;
      if (when.startsWith("between")) {
        receiving = receipt();
        await receiving;
      }
      throw droppedConnection();
    }) as typeof f.db.withAdvisoryLock;
    await staged.live(undefined, async (command) => {
      if (when.startsWith("before")) await (receiving = receipt());
      const read = f.db.queryOne.bind(f.db);
      f.db.queryOne = (async (sql: string, params?: unknown[]) => {
        const found = await read(sql, params);
        if (!receiving && sql.startsWith("SELECT id, state, provider_reference FROM neo_notification_attempts")) {
          receiving = receipt();
          // It may have to wait for the failure to be recorded, so it gets a moment and not more.
          await Promise.race([receiving, new Promise((resolve) => setTimeout(resolve, 500))]);
        }
        return found;
      }) as typeof f.db.queryOne;
      await recordNotificationQueueFailure(f.db, command, command.updatedAt);
    });
    assert.ok(receiving, "the receipt arrived");
    await receiving;
    for (const ms of [120_000, 240_000]) await staged.tick(ahead(ms));
    assert.equal(staged.sends.length, 1);
    assert.equal((await f.status(occurrenceId))?.state, "delivered");
    assert.deepEqual(await f.db.query("SELECT status FROM outbox_commands WHERE command_type = 'neo_notification'"), [{ status: "completed" }]);
    assert.deepEqual((await staged.holds()).map((hold) => hold.open), [false]);
  }));
}

for (const [moment, handed] of [["before the handover", false], ["after a handover whose reply was lost", true]] as const) {
  test(`erasing a person ${moment} ${handed ? "keeps" : "releases"} the money held, and nothing is sent after it`, () => withDb(async (f) => {
    const staged = await paidReminder(f);
    await f.publish();
    const erase = AsyncResource.bind(() => eraseParticipantNotifications(f.db, f.participantId, new Date().toISOString()));
    const reached = atHandover(f, async (save) => {
      if (handed) await save();
      await erase();
      if (handed) throw droppedConnection();
      return await save();
    });
    await staged.live();
    assert.equal(reached(), true);
    for (const ms of [120_000, 240_000]) await staged.tick(ahead(ms));
    assert.equal(staged.sends.length, 0);
    assert.deepEqual(await staged.holds(), [{ amount: 7, released: handed ? null : "not_sent", open: handed }]);
  }));
}

test("erasing a person once the handover is saved does not recall the send, and nothing of it is kept or tried again", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  await f.publish();
  const ids = async () => (await f.db.query<{ id: string }>("SELECT id FROM neo_notification_deliveries UNION ALL SELECT id FROM neo_notification_attempts")).map((row) => row.id);
  let sent: string[] = [];
  const erase = AsyncResource.bind(async () => {
    sent = await ids();
    await eraseParticipantNotifications(f.db, f.participantId, new Date().toISOString());
  });
  // The save succeeds, the person is erased, and only then does the worker learn that it may send.
  atHandover(f, async (save) => {
    const handed = await save();
    await erase();
    return handed;
  });
  await staged.live();
  assert.equal(staged.sends.length, 1, "a send already under way goes out");
  await (await signedReceipt(f, staged, "regular", true, sent[1]))();
  for (const ms of [120_000, 240_000, 360_000]) await staged.live(ahead(ms));
  assert.equal(staged.sends.length, 1, "and is never tried again");
  assert.deepEqual(await staged.holds(), [{ amount: 7, released: null, open: true }]);
  assert.deepEqual(await f.db.query(`SELECT status, canonical_payload_json AS payload, provider_reference AS reference, privacy_erased_at IS NOT NULL AS erased
    FROM outbox_commands WHERE command_type = 'neo_notification'`), [{ status: "cancelled", payload: "{}", reference: null, erased: true }]);
  // Only the money rows, which name no person, may still carry the send's own ids. Its words are nowhere.
  const tables = await f.db.query<{ name: string }>(`SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`);
  const found: string[] = [];
  for (const { name } of tables) {
    const traces = name.startsWith("neo_cost_") ? [f.participantId, phone.slice(1), "Drink water"] : [...sent, "Drink water"];
    if (await f.db.queryOne(`SELECT 1 FROM "${name}" t WHERE to_jsonb(t)::text LIKE ANY($1::text[])`, [traces.map((trace) => `%${trace}%`)])) found.push(name);
  }
  assert.equal(sent.length, 2);
  assert.deepEqual(found, []);
  for (const table of ["deliveries", "intents", "windows", "permissions", "preferences"]) {
    assert.deepEqual(await f.db.query(`SELECT 1 FROM neo_notification_${table} WHERE participant_id = $1`, [f.participantId]), [], table);
  }
}));

test("erasing a person whose worker died before the handover releases the money held", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  await f.publish();
  await diesBeforeHandover(staged);
  await eraseParticipantNotifications(f.db, f.participantId, new Date().toISOString());
  assert.deepEqual(await staged.holds(), [{ amount: 7, released: "not_sent", open: false }]);
}));

for (const step of ["the next worker", "a failing worker"]) {
  test(`${step} does not retry an attempt an older worker marked unknown, even one that was never handed over`, () => withDb(async (f) => {
    const staged = await paidReminder(f);
    const { occurrenceId } = await f.publish();
    await diesBeforeHandover(staged);
    // No known path offers such a command again. If one ever did, the notice still has to stay unknown.
    await f.db.execute("UPDATE neo_notification_attempts SET state = 'unknown'");
    await f.db.execute("UPDATE neo_notification_deliveries SET state = 'unknown', reason_code = 'provider_outcome_unknown'");
    await f.db.execute("UPDATE outbox_commands SET status = 'retry', next_attempt_at = created_at WHERE command_type = 'neo_notification'");
    if (step === "a failing worker") {
      const { id } = (await f.db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE command_type = 'neo_notification'"))!;
      await recordNotificationQueueFailure(f.db, await getOutboxCommand(f.db, id), new Date().toISOString());
    }
    await staysUnknown(f, staged, occurrenceId, 0);
  }));
}

for (const last of ["lets it go", "cannot be read", "refuses it"] as const) {
  test(`a worker does not put back its attempt once an older worker marked it unknown, when the last cost check ${last}`, () => withDb(async (f) => {
    const staged = await paidReminder(f);
    const { occurrenceId } = await f.publish();
    const { runtime } = staged.delivery;
    const check = runtime.sendStillFree!;
    runtime.sendStillFree = async (...args) => {
      runtime.sendStillFree = check;
      // What the failure step of an older worker saves when it paused after reading the command and finds this newer attempt.
      await f.db.execute("UPDATE neo_notification_attempts SET state = 'unknown'");
      await f.db.execute("UPDATE neo_notification_deliveries SET state = 'unknown', reason_code = 'provider_outcome_unknown'");
      if (last === "refuses it") return false;
      if (last === "lets it go") return await check(...args);
      dropConnection(staged, 3);
      throw droppedConnection();
    };
    await staged.live();
    await staysUnknown(f, staged, occurrenceId, 0);
  }));
}

test("a notice marked unknown during its send is not retried when Meta clearly refuses it", () => withDb(async (f) => {
  const staged = await paidReminder(f, "429");
  const { occurrenceId } = await f.publish();
  atHandover(f, async (save) => {
    const handed = await save();
    await f.db.execute("UPDATE neo_notification_attempts SET state = 'unknown'");
    await f.db.execute("UPDATE neo_notification_deliveries SET state = 'unknown', reason_code = 'provider_outcome_unknown'");
    return handed;
  });
  await staged.live();
  for (const ms of [120_000, 240_000, 360_000]) await staged.live(ahead(ms));
  assert.equal(staged.sends.length, 1);
  assert.deepEqual(await f.status(occurrenceId), { state: "failed", reasonCode: "provider_rejected" });
  assert.deepEqual((await staged.holds()).map((hold) => hold.open), [false], "the refusal proves that nothing was charged");
}));

test("an unknown notice whose worker then fails its last try still waits for an operator", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  const { occurrenceId } = await f.publish();
  await diesBeforeHandover(staged);
  await f.db.execute("UPDATE neo_notification_attempts SET state = 'unknown'");
  await f.db.execute("UPDATE neo_notification_deliveries SET state = 'unknown', reason_code = 'provider_outcome_unknown'");
  await f.db.execute("UPDATE outbox_commands SET status = 'dead_letter' WHERE command_type = 'neo_notification'");
  const { id } = (await f.db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE command_type = 'neo_notification'"))!;
  await recordNotificationQueueFailure(f.db, await getOutboxCommand(f.db, id), new Date().toISOString());
  await staysUnknown(f, staged, occurrenceId, 0);
}));

for (const handoff of ["pending", "sending", null]) {
  for (const end of ["erased", "closed by an operator"]) {
    test(`an attempt marked unknown with handover ${handoff} ${handoff === "pending" ? "releases" : "keeps"} its money when ${end}`, () => withDb(async (f) => {
      const staged = await paidReminder(f);
      const { occurrenceId } = await f.publish();
      await diesBeforeHandover(staged);
      // What an older worker makes of it: it does not read the handover, so any leftover attempt is unknown.
      await f.db.execute("UPDATE neo_notification_attempts SET handoff = NULL");
      await staged.tick(ahead(120_000));
      await f.db.execute("UPDATE neo_notification_attempts SET handoff = $1", [handoff]);
      assert.equal((await f.status(occurrenceId))?.state, "unknown");
      if (end === "erased") await eraseParticipantNotifications(f.db, f.participantId, new Date().toISOString());
      else {
        await f.db.execute(`INSERT INTO users (id, phone_number, roles_json, created_at, updated_at)
          VALUES ('ops-fixture', '+2348019600099', '["ops_admin"]', $1, $1)`, [new Date().toISOString()]);
        const delivery = (await f.db.queryOne<{ id: string }>("SELECT id FROM neo_notification_deliveries"))!;
        assert.equal(await closeUnknownNotification(f.db, delivery.id, { actorType: "admin", actorId: "ops-fixture" }, "Fixture check"), true);
        assert.deepEqual(await f.status(occurrenceId), { state: "failed", reasonCode: "provider_outcome_unresolved" });
      }
      for (const ms of [240_000, 360_000]) await staged.tick(ahead(ms));
      assert.equal(staged.sends.length, 0);
      const released = handoff === "pending";
      assert.deepEqual(await staged.holds(), [{ amount: 7, released: released ? "not_sent" : null, open: !released }]);
    }));
  }
}

test("a notice that was never handed over holds no money once its person can no longer be reached", () => withDb(async (f) => {
  const staged = await paidReminder(f);
  const { occurrenceId } = await f.publish();
  await diesBeforeHandover(staged);
  await f.db.execute("UPDATE users SET identity_state = 'erased' WHERE id = $1", [f.participantId]);
  await staged.tick(ahead(120_000));
  assert.equal(staged.sends.length, 0);
  assert.deepEqual(await f.status(occurrenceId), { state: "suppressed", reasonCode: "destination_unavailable" });
  assert.deepEqual(await staged.holds(), [{ amount: 7, released: "not_sent", open: false }]);
}));

test("a STOP check that cannot be read sends nothing and waits before trying again", () => withDb(async (f) => {
  const staged = await pricedStaging(f);
  const { occurrenceId } = await f.publish();
  const read = f.db.queryOne.bind(f.db);
  let dropped = false;
  f.db.queryOne = async <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
    if (!dropped && sql.startsWith(HANDOVER)) {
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
