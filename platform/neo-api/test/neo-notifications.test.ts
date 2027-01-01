import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { promisify } from "node:util";
import { createAppServer } from "../src/entry/dev-server";
import { createNeoTask, transitionNeoTask } from "../src/neo-core/tasks";
import type { ClosedBetaPolicy } from "../src/shared/closed-beta";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { AmbiguousProviderError, getOutboxCommand, ProviderResponseError, receiveInboxEvent, replayOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant, withCanonicalParticipantLock } from "../src/shared/identity";
import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { queueDueRetentionAlert, scheduleRetentionAlert } from "../src/shared/retention-notifications";
import { setBuyerNotificationConsent } from "../src/shared/saved-intents";
import { receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import type { MetaWhatsAppStatusReceipt } from "../src/shared/whatsapp-provider";
import type { NotificationIntent } from "../src/shared/notifications/contract";
import {
  closeUnknownNotification, dispatchNotification, NotificationRejectedError, recordNotificationQueueFailure, type NotificationAdapter, type NotificationRuntime,
} from "../src/shared/notifications/dispatch";
import {
  applyNotificationCommand, getNotificationPermission, getNotificationPreferences, notificationCommandReply, parseNotificationCommand,
  setNotificationPause, setNotificationPreferences, setNotificationPurposeConsent,
} from "../src/shared/notifications/preferences";
import {
  eraseParticipantNotifications, getNotificationActivity, getNotificationActivityCounts, getNotificationOffer,
  listNotificationActivity, markNotificationActivitySeen, publishNotificationIntent, sweepNotificationDigests,
} from "../src/shared/notifications/store";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../src/shared/notifications/templates";
import { createNotificationWhatsAppAdapter, receiveVerifiedNotificationStatuses } from "../src/shared/notifications/whatsapp";
import "./support/block-network";

const start = "2026-12-22T11:30:00.000Z";
const minute = 60_000;
const day = 24 * 60 * minute;
const shift = (now: string, ms: number) => new Date(Date.parse(now) + ms).toISOString();
const phone = "+2348019600011";
const otherPhone = "+2348019600012";
const secret = "local-notification-signature-fixture";
const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-test", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
const secondRoute = defineChannelRoute({
  ...route, routeId: "other-test", addressId: "other-number", operationalProfile: { ...route.operationalProfile, displayAddress: "+2348019000012" },
});
const routes = createChannelRouteDirectory(route, secondRoute);
const meta = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "fake", phoneNumberId: route.addressId });
const signature = (raw: string) => "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");

async function withDb(action: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    await action(await fixture(db));
  } finally {
    await db.close();
  }
}

async function fixture(db: AppDatabase) {
  const actor = { kind: "participant" as const, context: canonicalEntryFromVerifiedRoute(route, phone)! };
  const participantId = (await resolveCanonicalParticipant(db, actor.context))!.userId;
  const otherId = (await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute(route, otherPhone)!))!.userId;
  const sends: Parameters<NotificationAdapter["prepare"]>[0][] = [];
  const outcomes: Parameters<NonNullable<NotificationRuntime["onSendOutcome"]>>[0][] = [];
  let send: ReturnType<NotificationAdapter["prepare"]>["send"] = async () => ({ providerReference: `wamid.${randomUUID()}` });
  let now = start;
  const adapter: NotificationAdapter = {
    prepare(input) {
      return { content: { body: "A Neo task update is ready.", parameters: [] }, offer: { id: input.deliveryId },
        async send() { sends.push(input); return await send(); } };
    },
  };
  const runtime: NotificationRuntime = {
    enabled: true, environment: "test", routes: new Map([[route.routeId, route], [secondRoute.routeId, secondRoute]]),
    adapters: new Map([[route.routeId, adapter], [secondRoute.routeId, adapter]]), clock: () => now,
    onSendOutcome: (value) => { outcomes.push(value); },
  };
  const tick = (workerId = "notification-fixture") => runDurableWorkerOnce(db, {
    inbox: () => ({}), notificationsEnabled: runtime.enabled,
    outbox: (command) => dispatchNotification(db, command, runtime),
    afterOutboxFailure: (command) => recordNotificationQueueFailure(db, command, now),
  }, { workerId, now, clock: () => now });
  const make = (patch: Partial<NotificationIntent> = {}) => ({
    version: 1, participantId, routeId: route.routeId, eventType: "task_progress", data: { phase: "completed", count: 1 },
    purpose: "task_updates", priority: "normal", delivery: { mode: "immediate" }, expiresAt: shift(start, 45 * day),
    deduplicationKey: randomUUID(), correlationId: randomUUID(), sensitivity: "public", language: "en",
    cost: { estimatedMinor: 0, currency: "NGN" }, ...patch,
  } as NotificationIntent);
  const publish = (patch?: Partial<NotificationIntent>) => publishNotificationIntent(db, make(patch), now);
  const allow = (purpose: NotificationIntent["purpose"] = "task_updates") => setNotificationPurposeConsent(db, participantId, purpose, true);
  const get = (id: string) => getNotificationActivity(db, participantId, id);
  async function inbound(at: string, options: {
    body?: string; buttonText?: string; eventId?: string; route?: typeof route; noSignature?: boolean; sender?: string;
    closedBeta?: ClosedBetaPolicy;
  } = {}) {
    const target = options.route ?? route;
    const raw = JSON.stringify({
      object: "whatsapp_business_account", entry: [{ id: target.accountId, changes: [{ field: "messages", value: {
        metadata: { phone_number_id: target.addressId }, messages: [{
          from: (options.sender ?? phone).slice(1), id: options.eventId ?? `wamid.${randomUUID()}`,
          timestamp: String(Date.parse(at) / 1000),
          // A tapped template quick reply carries the payload and the visible label.
          ...(options.buttonText
            ? { type: "button", button: { payload: options.body ?? "Hello", text: options.buttonText } }
            : { type: "text", text: { body: options.body ?? "Hello" } }),
        }],
      } }] }],
    });
    return await receiveWhatsAppCallback(db, {
      provider: meta, rawBody: raw, signature: options.noSignature ? undefined : signature(raw), channelRoutes: routes,
      environment: "test", now, closedBeta: options.closedBeta, receiveApplicationStatuses: async () => false,
    });
  }
  return {
    db, actor, participantId, otherId, sends, outcomes, runtime, tick, make, publish, allow, get, inbound,
    setNow(value: string) { now = value; }, get now() { return now; },
    setSend(value: typeof send) { send = value; },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function operationsAdmin(f: Fixture) {
  await f.db.execute(
    "INSERT INTO users (id, phone_number, roles_json, created_at, updated_at) VALUES ('ops-fixture', '+2348019600099', $1, $2, $2)",
    [JSON.stringify(["ops_admin"]), start],
  );
  return { actorType: "admin", actorId: "ops-fixture" } as const;
}
const draft = {
  name: "neo_task_update", language: "en", version: 1, purpose: "task_updates", category: "utility",
  eventTypes: ["task_progress", "task_action_required"],
  variables: [{ field: "count", maxLength: 6, sensitivity: "public" }], quickReplies: [{ index: 0, choiceKey: "stop" }],
} as const;

async function template(f: Fixture, options: {
  scope?: Pick<typeof route, "provider" | "accountId" | "environment">;
  name?: string; language?: string; purpose?: NotificationIntent["purpose"];
  category?: "utility" | "marketing"; fetchedCategory?: "utility" | "marketing";
  status?: "approved" | "rejected" | "paused" | "disabled" | "pending" | "unavailable";
  at?: string;
} = {}) {
  const scope = options.scope ?? route;
  const definition = {
    ...draft, name: options.name ?? draft.name, language: options.language ?? draft.language,
    purpose: options.purpose ?? draft.purpose, category: options.category ?? draft.category,
    variables: [...draft.variables], quickReplies: [...draft.quickReplies],
  };
  await proposeNotificationTemplate(f.db, scope, definition);
  if (options.status) await saveNotificationTemplateSnapshot(f.db, scope, [{
    name: definition.name, language: definition.language, version: 1,
    category: options.fetchedCategory ?? definition.category, status: options.status, bodyVariableCount: 1, quickReplyIndices: [0],
  }], options.at ?? f.now);
}

async function state(f: Fixture, id: string, expected: string, reasonCode: string | null = null) {
  const activity = await f.get(id);
  assert.equal(activity?.state, expected);
  assert.equal(activity?.reasonCode, reasonCode);
}

for (const [name, age, sends] of [
  ["5 minutes", 5 * minute, 1], ["23h59m", day - minute, 1], ["exactly 24h", day, 0], ["48 hours", 2 * day, 0], ["30 days", 30 * day, 0],
] as const) {
  test(`verified inbound ${name} ago: ${sends ? "in-session" : "held with zero sends"}`, () => withDb(async (f) => {
    await f.allow();
    await f.inbound(shift(start, -age));
    const { id } = await f.publish();
    await f.tick();
    assert.equal(f.sends.length, sends);
    if (sends) assert.deepEqual(f.sends[0].eligibility, { mode: "in_session" });
    await state(f, id, sends ? "accepted" : "held", sends ? null : "template_unavailable");
  }));
}

test("signed inbound tracks exact routes and monotonic time, ignores future events and rejects invalid signatures", () => withDb(async (f) => {
  await f.allow();
  await assert.rejects(f.inbound(start, { noSignature: true }), /signature/);
  const notInvited = "+2348019600013";
  await f.inbound(start, { sender: notInvited, closedBeta: {
    enabled: true, phoneNumbers: new Set(), sandboxLogisticsEnabled: false, sandboxPayoutsEnabled: false,
  } });
  assert.equal(await f.db.queryOne("SELECT 1 FROM users WHERE phone_number = $1", [notInvited]), undefined);
  await f.inbound(shift(start, 5 * minute));
  await f.inbound(shift(start, -5 * minute), { route: secondRoute });
  const held = await f.publish();
  await f.tick();
  await state(f, held.id, "held", "template_unavailable");
  assert.equal(f.sends.length, 0);
  const eventId = "wamid.repeated";
  await f.inbound(shift(start, -minute), { eventId });
  await f.inbound(shift(start, -day - minute));
  const duplicate = await f.inbound(shift(start, -day), { eventId });
  assert.equal(duplicate?.duplicate, true);
  const window = await f.db.queryOne<{ last_inbound_at: Date }>(
    "SELECT last_inbound_at FROM neo_notification_windows WHERE participant_id = $1 AND route_id = $2", [f.participantId, route.routeId],
  );
  assert.equal(window?.last_inbound_at.toISOString(), shift(start, -minute));
  await f.tick();
  assert.equal(f.sends.length, 0);
}));

test("notification queued inside the window uses the approved template after the window closes", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(shift(start, -day + minute));
  const { id } = await f.publish({ delivery: { mode: "scheduled", at: shift(start, 2 * minute) } });
  await f.tick();
  assert.equal(f.sends.length, 0);
  f.setNow(shift(start, 2 * minute));
  await template(f, { status: "approved" });
  await f.tick();
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0].eligibility, {
    mode: "template", template: { name: draft.name, languageCode: "en", bodyParameters: ["1"], quickReplies: [...draft.quickReplies] },
  });
  await state(f, id, "accepted");
}));

for (const [name, options] of [
  ["missing", null], ["draft", {}], ["pending", { status: "pending" }], ["rejected", { status: "rejected" }],
  ["paused", { status: "paused" }], ["disabled", { status: "disabled" }], ["unavailable", { status: "unavailable" }],
  ["wrong language", { status: "approved", language: "en_GB" }],
  ["wrong environment", { status: "approved", scope: { ...route, environment: "local" } }],
  ["wrong provider", { status: "approved", scope: { ...route, provider: "mock" } }],
  ["wrong account", { status: "approved", scope: { ...route, accountId: "other-account" } }],
  ["wrong purpose", { status: "approved", purpose: "job_updates" }],
  ["wrong category", { status: "approved", fetchedCategory: "marketing" }],
  ["stale", { status: "approved", at: shift(start, -day) }],
] as const) {
  test(`outside the window: ${name} template cannot send`, () => withDb(async (f) => {
    await f.allow();
    if (options) await template(f, options);
    const { id } = await f.publish();
    await f.tick();
    assert.equal(f.sends.length, 0);
    await state(f, id, "held", "template_unavailable");
  }));
}

test("template approval withdrawn after enqueue is rechecked before dispatch", () => withDb(async (f) => {
  await f.allow();
  await template(f, { status: "approved", at: shift(start, -minute) });
  const { id } = await f.publish();
  await template(f, { status: "paused" });
  await f.tick();
  assert.equal(f.sends.length, 0);
  await state(f, id, "held", "template_unavailable");
}));

test("no grant and grant withdrawn before dispatch both prevent sends", () => withDb(async (f) => {
  await f.inbound(start);
  const noGrant = await f.publish();
  await f.tick();
  await state(f, noGrant.id, "suppressed", "consent_required");
  await f.allow();
  const withdrawn = await f.publish();
  await setNotificationPurposeConsent(f.db, f.participantId, "task_updates", false);
  await f.tick();
  await state(f, withdrawn.id, "suppressed", "consent_required");
  assert.equal(f.sends.length, 0);
}));

test("purpose and task pauses defer independently from consent", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const task = await createNeoTask(f.db, f.actor, {
    requestId: randomUUID(), purpose: "Check an update", definition: { version: 1, completion: { kind: "verified_fact" } },
  }, start);
  const taskUntil = shift(start, 2 * minute);
  await setNotificationPause(f.db, f.participantId, { purpose: "task_updates" }, shift(start, minute));
  await setNotificationPause(f.db, f.participantId, { taskId: task.id }, taskUntil);
  const { id } = await f.publish({ taskId: task.id });
  await f.tick();
  assert.equal(f.sends.length, 0);
  await state(f, id, "deferred", "paused");
  f.setNow(shift(start, minute));
  await f.tick();
  assert.equal(f.sends.length, 0);
  f.setNow(taskUntil);
  await f.tick();
  assert.equal(f.sends.length, 1);
}));

test("STOP is a whole-message opt-out and ordinary inbound and HELP never restore consent", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start, { body: "stop shopping search" });
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).optedOut, false);
  const { id } = await f.publish();
  await f.inbound(start, { body: "STOP" });
  await f.inbound(start, { body: "HELP" });
  await f.inbound(start, { body: "Hi again" });
  await f.tick();
  assert.equal(f.sends.length, 0);
  await state(f, id, "suppressed", "opted_out");
  assert.equal((await getNotificationPermission(f.db, f.participantId, "purpose", "task_updates"))?.granted, false);
  const later = await f.publish();
  await f.tick();
  assert.equal(f.sends.length, 0);
  await state(f, later.id, "suppressed", "opted_out");
}));

test("a signed STOP quick reply with an opaque body still opts out", () => withDb(async (f) => {
  await f.allow();
  const { id } = await f.publish();
  await f.inbound(start, { body: "n9Wq3Y3nqx", buttonText: "Stop" });
  await f.tick();
  assert.equal(f.sends.length, 0);
  await state(f, id, "suppressed", "opted_out");
}));

test("commands preserve support and programme scopes and apply specific preference changes", () => withDb(async (f) => {
  await f.allow();
  await f.allow("job_updates");
  await f.inbound(start, { body: "stop job updates" });
  assert.equal((await getNotificationPermission(f.db, f.participantId, "purpose", "job_updates"))?.granted, false);
  assert.equal((await getNotificationPermission(f.db, f.participantId, "purpose", "task_updates"))?.granted, true);
  for (const command of ["send my summaries at 7 pm", "pause everything until Monday"]) {
    await applyNotificationCommand(f.db, f.participantId, parseNotificationCommand(command)!, start);
  }
  let prefs = await getNotificationPreferences(f.db, f.participantId);
  assert.equal(prefs.digestMinute, 19 * 60);
  assert.equal(prefs.pausedUntil, "2026-12-27T23:00:00.000Z");
  await applyNotificationCommand(f.db, f.participantId, parseNotificationCommand("resume")!, start);
  prefs = await getNotificationPreferences(f.db, f.participantId);
  assert.equal(prefs.pausedUntil, undefined);
  assert.equal(await applyNotificationCommand(f.db, f.participantId, parseNotificationCommand("what notifications have I enabled?")!, start),
    "Enabled: task updates.");
  assert.equal(parseNotificationCommand("HELP")?.kind, "help");
  assert.equal(parseNotificationCommand("PRIVACY"), undefined);
}));

test("two typed events publish through one API, duplicate is stable and a conflicting payload is rejected", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const input = f.make();
  const one = await publishNotificationIntent(f.db, input, start);
  const dup = await publishNotificationIntent(f.db, { ...input, cost: { currency: "NGN", estimatedMinor: 0 } }, start);
  assert.deepEqual(dup, { id: one.id, duplicate: true });
  await assert.rejects(publishNotificationIntent(f.db, { ...input, priority: "action_required" }, start), /conflicts/);
  const second = await f.publish({ eventType: "task_action_required", data: { action: "review" }, priority: "action_required" });
  await f.tick();
  await f.tick();
  assert.equal(f.sends.length, 2);
  assert.equal((await f.get(second.id))?.eventType, "task_action_required");
  assert.equal((await f.get(one.id))?.eventType, "task_progress");
  assert.equal((await listNotificationActivity(f.db, f.participantId)).length, 2);
}));

test("publishing inside the caller transaction rolls back the intent and outbox together", () => withDb(async (f) => {
  const input = f.make();
  await assert.rejects(f.db.transaction(async (tx) => {
    await publishNotificationIntent(tx, input, start);
    throw new Error("rollback fixture");
  }), /rollback fixture/);
  assert.deepEqual(await listNotificationActivity(f.db, f.participantId), []);
  await f.tick();
  assert.equal(f.sends.length, 0);
}));

test("two concurrent workers cannot send the same intent twice", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  await Promise.all([f.tick("one"), f.tick("two")]);
  assert.equal(f.sends.length, 1);
  await state(f, id, "accepted");
}));

test("an expired worker claim with a committed send marker becomes unknown without a second send", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  f.setSend(async () => {
    f.setNow(shift(start, minute));
    return { providerReference: "wamid.after-claim-expired" };
  });
  await f.tick("worker-that-lost-lease");
  assert.equal(f.sends.length, 1);
  await f.tick("replacement-worker");
  assert.equal(f.sends.length, 1);
  await state(f, id, "unknown", "provider_outcome_unknown");
}));

test("possible acceptance timeout stays unknown, is not replayable, and is resolved by a signed receipt", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  f.setSend(async () => { throw new AmbiguousProviderError("provider timed out"); });
  const after = await f.tick();
  await state(f, id, "unknown", "provider_outcome_unknown");
  const commandId = after.outbox!.id;
  assert.equal((await getOutboxCommand(f.db, commandId)).status, "reconciling");
  await assert.rejects(replayOutboxCommand(f.db, commandId, { actorType: "system", actorId: "test" }, start), /cannot be replayed/);
  await f.tick();
  assert.equal(f.sends.length, 1);
  const receipt = receiptFor(f, "delivered", "wamid.recovered");
  const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: route.accountId, changes: [{
    field: "messages", value: { metadata: { phone_number_id: route.addressId }, statuses: [{
      id: receipt.providerReference, recipient_id: receipt.recipient, status: receipt.status, biz_opaque_callback_data: receipt.callbackData,
    }] },
  }] }] });
  await receiveWhatsAppCallback(f.db, { provider: meta, rawBody: raw, signature: signature(raw), channelRoutes: routes,
    environment: "test", now: f.now, receiveApplicationStatuses: async () => false });
  await state(f, id, "delivered");
  assert.equal((await getOutboxCommand(f.db, commandId)).status, "completed");
  assert.equal(f.sends.length, 1);
}));

function receiptFor(f: Fixture, status: MetaWhatsAppStatusReceipt["status"], reference: string): MetaWhatsAppStatusReceipt {
  return {
    address: { businessAccountId: route.accountId, phoneNumberId: route.addressId },
    recipient: phone.slice(1), callbackData: `neo-notification:${f.sends.at(-1)!.attemptId}`, status, providerReference: reference,
  };
}

test("out-of-order, duplicate and mismatched receipts never regress read or open a window", () => withDb(async (f) => {
  await f.allow();
  await template(f, { status: "approved" });
  const { id } = await f.publish();
  const reference = "wamid.receipt-test";
  f.setSend(async () => ({ providerReference: reference }));
  await f.tick();
  assert.equal(f.sends[0].eligibility.mode, "template");
  const wrong = { ...receiptFor(f, "read", reference), recipient: otherPhone.slice(1) };
  assert.equal(await receiveVerifiedNotificationStatuses(f.db, [wrong], routes, "test", start), false);
  await state(f, id, "accepted");
  const receipts = (["read", "failed", "sent", "delivered", "read"] as const).map((status) => receiptFor(f, status, reference));
  await receiveVerifiedNotificationStatuses(f.db, receipts, routes, "test", start);
  await state(f, id, "read");
  assert.equal(f.sends.length, 1);
  assert.equal(await f.db.queryOne("SELECT 1 FROM neo_notification_windows WHERE participant_id = $1", [f.participantId]), undefined);
}));

test("concurrent and repeated daily digest sweeps build one bundle with both items", () => withDb(async (f) => {
  await f.allow();
  f.setNow("2026-12-22T07:57:00.000Z");
  const first = await f.publish({ delivery: { mode: "daily_digest" } });
  const second = await f.publish({ delivery: { mode: "daily_digest" } });
  assert.equal(await sweepNotificationDigests(f.db, f.now), 0);
  f.setNow("2026-12-22T08:05:00.000Z");
  await f.inbound(f.now);
  const results = await Promise.all([sweepNotificationDigests(f.db, f.now), sweepNotificationDigests(f.db, f.now)]);
  assert.equal(results.reduce((sum, value) => sum + value, 0), 1);
  assert.equal(await sweepNotificationDigests(f.db, f.now), 0);
  await f.tick();
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].intents.length, 2);
  await state(f, first.id, "accepted");
  await state(f, second.id, "accepted");
}));

test("daily digest crosses midnight and timezone change without losing or duplicating an item", () => withDb(async (f) => {
  await f.allow();
  f.setNow("2026-12-22T07:55:00.000Z");
  const first = await f.publish({ delivery: { mode: "daily_digest" } });
  f.setNow("2026-12-22T08:05:00.000Z");
  await f.inbound(f.now);
  assert.equal(await sweepNotificationDigests(f.db, f.now), 1);
  await f.tick();
  await state(f, first.id, "accepted");
  f.setNow("2026-12-22T22:58:00.000Z");
  const second = await f.publish({ delivery: { mode: "daily_digest" } });
  f.setNow("2026-12-22T23:05:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 0);
  await setNotificationPreferences(f.db, f.participantId, { timezone: "Asia/Tokyo" });
  f.setNow("2026-12-23T00:05:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 0);
  f.setNow("2026-12-23T08:05:00.000Z");
  await f.inbound(f.now);
  assert.equal(await sweepNotificationDigests(f.db, f.now), 1);
  assert.equal(await sweepNotificationDigests(f.db, f.now), 0);
  await f.tick();
  await state(f, second.id, "accepted");
  assert.deepEqual(f.sends.map((send) => send.intents[0].deduplicationKey).length, 2);
}));

test("weekly digest uses the configured local weekday and keeps later items for the next week", () => withDb(async (f) => {
  await f.allow();
  f.setNow("2026-12-20T20:00:00.000Z");
  const prior = await f.publish({ delivery: { mode: "weekly_digest" } });
  f.setNow("2026-12-21T08:05:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 1);
  await f.inbound(f.now);
  await f.tick();
  await state(f, prior.id, "accepted");
  const later = await f.publish({ delivery: { mode: "weekly_digest" } });
  f.setNow("2026-12-27T23:05:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 0);
  f.setNow("2026-12-28T08:05:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 1);
  await f.inbound(f.now);
  await f.tick();
  await state(f, later.id, "accepted");
  assert.equal(f.sends.length, 2);
}));

test("overnight quiet hours and the local daily cap defer without calling the provider", () => withDb(async (f) => {
  await f.allow();
  await setNotificationPreferences(f.db, f.participantId, { dailyCap: 1 });
  f.setNow("2026-12-22T22:55:00.000Z");
  await f.inbound(f.now);
  const quiet = await f.publish();
  await f.tick();
  await state(f, quiet.id, "deferred", "quiet_hours");
  f.setNow("2026-12-22T23:05:00.000Z");
  await f.tick();
  assert.equal(f.sends.length, 0);
  f.setNow("2026-12-23T07:00:00.000Z");
  await f.tick();
  await state(f, quiet.id, "accepted");
  const capped = await f.publish();
  await f.tick();
  await state(f, capped.id, "deferred", "daily_cap");
  assert.equal(f.sends.length, 1);
}));

test("expired entitlement and notification suppress sends even with consent and an open window", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  f.runtime.hasEntitlement = async (_db, _intent, now) => now < shift(start, minute);
  const entitled = await f.publish({ requiresEntitlement: true, delivery: { mode: "scheduled", at: shift(start, 2 * minute) } });
  const expiring = await f.publish({ expiresAt: shift(start, minute) });
  f.setNow(shift(start, 2 * minute));
  await f.tick();
  await f.tick();
  assert.equal(f.sends.length, 0);
  await state(f, entitled.id, "suppressed", "entitlement_required");
  await state(f, expiring.id, "suppressed", "expired");
}));

test("sensitive fields are rejected and private updates stay in history outside the window", () => withDb(async (f) => {
  await f.allow();
  await template(f, { status: "approved" });
  await assert.rejects(f.publish({ data: { phase: "started", count: 1, address: "private" } } as Partial<NotificationIntent>), /Invalid/);
  await assert.rejects(f.publish({ data: { phase: "private\ntext", count: 1 } } as unknown as Partial<NotificationIntent>), /Invalid/);
  const { id } = await f.publish({ sensitivity: "private" });
  await f.tick();
  assert.equal(f.sends.length, 0);
  await state(f, id, "held", "private_outside_window");
}));

test("another participant cannot fetch an activity, acknowledge it, read an offer or publish another participant's task", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  await f.tick();
  const offerId = f.sends[0].deliveryId;
  assert.deepEqual(await getNotificationOffer(f.db, f.participantId, offerId), { id: offerId });
  assert.equal(await getNotificationOffer(f.db, f.otherId, offerId), undefined);
  assert.equal(await getNotificationActivity(f.db, f.otherId, id), undefined);
  assert.deepEqual(await listNotificationActivity(f.db, f.otherId), []);
  assert.equal(await markNotificationActivitySeen(f.db, f.otherId, id, start), false);
  const task = await createNeoTask(f.db, f.actor, {
    requestId: randomUUID(), purpose: "Check a fixture", definition: { version: 1, completion: { kind: "verified_fact" } },
  }, start);
  await assert.rejects(f.publish({ participantId: f.otherId, taskId: task.id }), /scope not found/);
  await f.tick();
  assert.equal(f.sends.length, 1);
}));

test("cancelled task suppresses an already queued notification", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const task = await createNeoTask(f.db, f.actor, {
    requestId: randomUUID(), purpose: "Check a fixture", definition: { version: 1, completion: { kind: "verified_fact" } },
  }, start);
  const { id } = await f.publish({ taskId: task.id });
  await transitionNeoTask(f.db, f.actor, {
    taskId: task.id, expectedVersion: task.version, requestId: randomUUID(), action: { operation: "cancel" },
  }, start);
  await f.tick();
  await state(f, id, "suppressed", "task_unavailable");
  assert.equal(f.sends.length, 0);
}));

test("opt-in to utility updates does not cover marketing and a utility template cannot be used for marketing", () => withDb(async (f) => {
  await f.allow();
  await template(f, { status: "approved" });
  const { id } = await f.publish({ purpose: "price_drop_alerts" });
  await f.tick();
  await state(f, id, "suppressed", "consent_required");
  await f.allow("price_drop_alerts");
  const wrongTemplate = await f.publish({ purpose: "price_drop_alerts" });
  await f.tick();
  await state(f, wrongTemplate.id, "held", "template_unavailable");
  assert.equal(f.sends.length, 0);
  await assert.rejects(template(f, { purpose: "price_drop_alerts", category: "utility" }), /Invalid notification template/);
  await template(f, { name: "price_drop", purpose: "price_drop_alerts", category: "marketing", status: "approved" });
  const allowed = await f.publish({ purpose: "price_drop_alerts" });
  await f.tick();
  assert.equal(f.sends.length, 1);
  await state(f, allowed.id, "accepted");
  assert.equal(f.outcomes[0].category, "marketing");
  assert.equal(f.outcomes[0].windowOpen, false);
}));

test("on demand, action-required only, already seen and no change never send unwanted updates", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  await setNotificationPreferences(f.db, f.participantId, { deliveryPreference: "on_demand" });
  const demand = await f.publish({ priority: "action_required" });
  await f.tick();
  await state(f, demand.id, "held", "delivery_preference");
  await setNotificationPreferences(f.db, f.participantId, { deliveryPreference: "action_required" });
  const normal = await f.publish();
  await f.tick();
  assert.equal((await f.get(normal.id))?.reasonCode, "delivery_preference");
  await setNotificationPreferences(f.db, f.participantId, { deliveryPreference: "all" });
  const seen = await f.publish();
  assert.equal(await markNotificationActivitySeen(f.db, f.participantId, seen.id, start), true);
  await f.tick();
  await state(f, seen.id, "suppressed", "already_seen");
  const noChange = await f.publish({ data: { phase: "no_change", count: 0 } });
  await f.tick();
  await state(f, noChange.id, "suppressed", "no_change");
  assert.equal(f.sends.length, 0);
  await setNotificationPreferences(f.db, f.participantId, { includeNoChange: true });
  const allowed = await f.publish({ data: { phase: "no_change", count: 0 } });
  await f.tick();
  assert.equal(f.sends.length, 1);
  await state(f, allowed.id, "accepted");
}));

test("budget is checked at send time and unknown estimates stay null", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const cost = { estimatedMinor: null, currency: "NGN" };
  const blocked = await f.publish({ cost });
  await f.tick();
  assert.equal(f.sends.length, 0);
  await state(f, blocked.id, "held", "budget_unavailable");
  f.runtime.hasBudget = async (_db, _intents, estimate) => {
    assert.deepEqual(estimate, cost);
    return true;
  };
  const allowed = await f.publish({ cost });
  await f.tick();
  assert.equal(f.sends.length, 1);
  await state(f, allowed.id, "accepted");
  const entry = await f.db.queryOne<{ estimated_minor: number | null; observed_minor: number | null }>(
    "SELECT estimated_minor, observed_minor FROM neo_notification_attempts WHERE id = $1", [f.sends[0].attemptId],
  );
  assert.deepEqual(entry, { estimated_minor: null, observed_minor: null });
}));

test("known transient rejections back off and recheck STOP before retry", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  f.setSend(async () => { throw new NotificationRejectedError("provider_rejected", true); });
  const work = await f.tick();
  assert.equal(work.outbox?.status, "retry");
  assert.ok(work.outbox!.nextAttemptAt > start);
  await state(f, id, "deferred", "provider_rejected");
  await f.inbound(start, { body: "STOP" });
  f.setNow(shift(start, minute));
  await f.tick();
  await state(f, id, "suppressed", "opted_out");
  assert.equal(f.sends.length, 1);
}));

for (const [code, reason] of [[131050, "provider_opt_out"], [131049, "provider_frequency_cap"]] as const) {
  test(`Meta error ${code} is terminal without blind retry`, () => withDb(async (f) => {
    await f.allow("price_drop_alerts");
    await template(f, { name: "price_drop", purpose: "price_drop_alerts", category: "marketing", status: "approved" });
    let calls = 0;
    const localProvider = {
      ...meta, prepareMessageSend: undefined, async sendMessage() {
        calls += 1;
        throw new ProviderResponseError("Fixture rejected the send", { error: { code } }, 400);
      },
    };
    f.runtime.adapters = new Map([[route.routeId, createNotificationWhatsAppAdapter(localProvider)]]);
    const { id } = await f.publish({ purpose: "price_drop_alerts" });
    await f.tick();
    await state(f, id, "failed", reason);
    await f.tick();
    assert.equal(calls, 1);
    if (code === 131050) {
      const later = await f.publish({ purpose: "price_drop_alerts" });
      await f.tick();
      await state(f, later.id, "suppressed", "provider_opt_out");
      assert.equal(calls, 1);
    }
  }));
}

test("superseding updates suppress older work and provider route absence holds history", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const earlier = await f.publish({ supersedeKey: "status" });
  f.setNow(shift(start, 1000));
  const later = await f.publish({ supersedeKey: "status" });
  await f.tick();
  await state(f, earlier.id, "suppressed", "superseded");
  assert.equal(f.sends.length, 0);
  f.runtime.adapters = new Map();
  await f.tick();
  await state(f, later.id, "held", "provider_unavailable");
  assert.equal(f.sends.length, 0);
}));

test("dispatch flag defaults off and a disabled worker leaves queued commands untouched", () => withDb(async (f) => {
  assert.equal(readEnv({ APP_ENV: "test", DATABASE_URL: testPostgresDatabaseUrl() }).NEO_NOTIFICATION_DISPATCH_ENABLED, false);
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  f.runtime.enabled = false;
  const work = await f.tick();
  assert.equal(work.outbox, undefined);
  await state(f, id, "queued");
  assert.equal(f.sends.length, 0);
}));

test("participant erasure removes private records and cancels pending outbox sends", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const before = await f.publish();
  await f.tick();
  await state(f, before.id, "accepted");
  await f.publish();
  assert.deepEqual(await getNotificationActivityCounts(f.db, f.participantId), { outstanding: 1, failed: 0 });
  const commands = await f.db.query<{ id: string }>("SELECT id FROM outbox_commands WHERE command_type = 'neo_notification'");
  await eraseParticipantNotifications(f.db, f.participantId, start);
  assert.deepEqual(await listNotificationActivity(f.db, f.participantId), []);
  assert.equal(await getNotificationOffer(f.db, f.participantId, f.sends[0].deliveryId), undefined);
  assert.equal(await f.db.queryOne("SELECT 1 FROM neo_notification_attempts LIMIT 1"), undefined);
  assert.equal(await f.db.queryOne("SELECT 1 FROM neo_notification_windows LIMIT 1"), undefined);
  for (const command of commands) {
    const row = await getOutboxCommand(f.db, command.id);
    assert.equal(row.status, "cancelled");
    assert.deepEqual(row.payload, {});
    assert.equal(row.providerReference, undefined);
  }
  await f.tick();
  assert.equal(f.sends.length, 1);
}));

test("a service window that closes during payload preparation causes a fresh decision before any send", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(shift(start, -day + 1000));
  const adapter = f.runtime.adapters.get(route.routeId)!;
  f.runtime.adapters = new Map([[route.routeId, {
    prepare(input) {
      f.setNow(shift(start, 1000));
      return adapter.prepare(input);
    },
  }]]);
  const { id } = await f.publish();
  await f.tick();
  await state(f, id, "deferred", "policy_changed");
  await f.tick();
  await state(f, id, "held", "template_unavailable");
  assert.equal(f.sends.length, 0);
}));

test("enabled local worker sends through a registered, signed mock WhatsApp route", () => withDb(async (f) => {
  const env = readEnv({
    APP_ENV: "test", DATABASE_URL: testPostgresDatabaseUrl(), NEO_NOTIFICATION_DISPATCH_ENABLED: "true",
    MOCK_WHATSAPP_PROVIDER: "true", META_WHATSAPP_BUSINESS_ACCOUNT_ID: "12345", META_WHATSAPP_PHONE_NUMBER_ID: "12346",
  });
  const sends: string[] = [];
  const server = createAppServer({ db: f.db, env, whatsappProvider: {
    ...mockWhatsAppProvider,
    async sendMessage(message) {
      if (message.commandContext?.statusCallbackData?.startsWith("neo-notification:")) sends.push(message.toPhoneNumber);
      return { providerMessageId: `wamid.${randomUUID()}` };
    },
  } });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as { port: number };
    const now = new Date().toISOString();
    const raw = JSON.stringify({
      eventId: randomUUID(), providerMessageId: "wamid.smoke-inbound", fromPhoneNumber: phone, messageType: "text",
      body: "Hello Neo", occurredAt: now, channelAddress: { businessAccountId: "12345", phoneNumberId: "12346" },
    });
    const response = await fetch(`http://127.0.0.1:${address.port}/webhooks/whatsapp`, {
      method: "POST", body: raw,
      headers: {
        "x-neo-whatsapp-signature": "sha256=" + createHmac("sha256", "mock-whatsapp-webhook-secret").update(raw).digest("hex"),
      },
    });
    assert.equal(response.status, 200, await response.text());
    await f.allow();
    await setNotificationPreferences(f.db, f.participantId, { quietFrom: 0, quietTo: 0 });
    const { id } = await publishNotificationIntent(f.db, f.make({
      routeId: "commerce-primary", expiresAt: shift(now, 5 * minute),
    }));
    for (let check = 0; check < 100 && (await f.get(id))?.state === "queued"; check++) await delay(100);
    await state(f, id, "accepted");
    assert.deepEqual(sends, [phone]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}));

test("repair: signed STOP variants are whole-message matches and cover marketing purposes", () => {
  for (const body of ["STOP.", "Stop!", "STOP please", "stop all", "unsubscribe", "opt out", "stop notifications", "stop messages"]) {
    assert.equal(parseNotificationCommand(body)?.kind, "stop_all", body);
  }
  assert.deepEqual(parseNotificationCommand("stop price alerts"), { kind: "stop_purpose", purpose: "price_drop_alerts" });
  assert.equal(parseNotificationCommand("stop shopping search"), undefined);
});

test("repair: durable inbox accepts STOP while notification bookkeeping fails and blocks the next attempt", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  await f.db.execute("ALTER TABLE neo_notification_preferences RENAME TO temporarily_unavailable_preferences");
  try {
    const receipt = await f.inbound(start, { body: "STOP.", eventId: "wamid.bookkeeping-failed" });
    assert.ok(receipt?.event.id);
    await f.tick();
    assert.equal(f.sends.length, 0);
  } finally {
    await f.db.execute("ALTER TABLE temporarily_unavailable_preferences RENAME TO neo_notification_preferences");
  }
  f.setNow(shift(start, minute));
  await f.tick();
  await state(f, id, "suppressed", "opted_out");
  assert.equal(f.sends.length, 0);
}));

test("repair: the local inbox accepts both messages in a verified batch and applies STOP", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  const envelope = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: route.accountId, changes: [{
    field: "messages", value: { metadata: { phone_number_id: route.addressId }, messages: ["Hello", "STOP"].map((body, index) => ({
      from: phone.slice(1), id: `wamid.batched-${index}`, type: "text",
      timestamp: String(Date.parse(start) / 1000), text: { body },
    })) },
  }] }] });
  const provider = {
    ...meta, parseInboundWebhookBatch: (body: string) => {
      const source = JSON.parse(body);
      return source.entry[0].changes[0].value.messages.map((_: unknown, index: number) => {
        const copy = JSON.parse(body);
        copy.entry[0].changes[0].value.messages = [source.entry[0].changes[0].value.messages[index]];
        return meta.parseInboundWebhook(JSON.stringify(copy));
      });
    },
  };
  await receiveWhatsAppCallback(f.db, { provider, rawBody: envelope, signature: signature(envelope),
    channelRoutes: routes, environment: "test", now: start, receiveApplicationStatuses: async () => false });
  const rows = await f.db.query<{ provider_event_id: string }>(
    "SELECT provider_event_id FROM inbox_events WHERE provider_event_id LIKE '%:wamid.batched-%' ORDER BY receipt_order");
  assert.equal(rows.length, 2);
  await f.tick();
  await state(f, id, "suppressed", "opted_out");
  assert.equal(f.sends.length, 0);
}));

test("repair: transient preparation failures retry and never reach the provider", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  f.runtime.hasBudget = async () => { throw Object.assign(new Error("serialization failure"), { code: "40001" }); };
  const pass = await f.tick();
  assert.equal(pass.outbox?.status, "retry");
  assert.equal(f.sends.length, 0);
  f.runtime.hasBudget = async () => true;
  f.setNow(shift(start, minute));
  await f.tick();
  await state(f, id, "accepted");
  assert.equal(f.sends.length, 1);
}));

test("repair: an in-flight adapter can receive STOP without waiting for the provider", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const first = await f.publish();
  const second = await f.publish({ delivery: { mode: "scheduled", at: shift(start, minute) } });
  let receivedBeforeProviderFinished = false;
  f.setSend(async () => {
    receivedBeforeProviderFinished = await Promise.race([
      f.inbound(start, { body: "STOP" }).then(() => true),
      delay(2000, false),
    ]);
    return { providerReference: "wamid.in-flight" };
  });
  await f.tick();
  assert.equal(receivedBeforeProviderFinished, true);
  await state(f, first.id, "accepted");
  f.setNow(shift(start, minute));
  await f.tick();
  await state(f, second.id, "suppressed", "opted_out");
  assert.equal(f.sends.length, 1);
}));

test("repair: async Meta 131050 receipts revoke marketing and preserve utility consent", () => withDb(async (f) => {
  await f.allow();
  await f.allow("price_drop_alerts");
  await f.inbound(start);
  const first = await f.publish({ purpose: "price_drop_alerts" });
  const reference = "wamid.marketing-opt-out";
  f.setSend(async () => ({ providerReference: reference }));
  await f.tick();
  await state(f, first.id, "accepted");
  const later = await f.publish({ purpose: "price_drop_alerts" });
  const receipt = receiptFor(f, "failed", reference);
  const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: route.accountId, changes: [{
    field: "messages", value: { metadata: { phone_number_id: route.addressId }, statuses: [{
      id: receipt.providerReference, recipient_id: receipt.recipient, status: receipt.status,
      biz_opaque_callback_data: receipt.callbackData, errors: [{ code: 131050 }],
    }] },
  }] }] });
  await receiveWhatsAppCallback(f.db, { provider: meta, rawBody: raw, signature: signature(raw), channelRoutes: routes,
    environment: "test", now: f.now, receiveApplicationStatuses: async () => false });
  await state(f, first.id, "failed", "provider_delivery_failed");
  await f.tick();
  await state(f, later.id, "suppressed", "provider_opt_out");
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).marketingOptedOut, true);
  assert.equal((await getNotificationPermission(f.db, f.participantId, "purpose", "task_updates"))?.granted, true);
  assert.equal(f.sends.length, 1);
}));

test("repair: template selection cannot use a different event or rank unrelated names by version", () => withDb(async (f) => {
  await f.allow();
  const eventTypes = ["task_progress"] as const;
  const laterName = { ...draft, eventTypes, name: "z_task_progress", version: 10, variables: [...draft.variables], quickReplies: [] };
  const earlierName = { ...laterName, name: "a_task_progress", version: 1 };
  for (const definition of [laterName, earlierName]) await proposeNotificationTemplate(f.db, route, definition);
  await saveNotificationTemplateSnapshot(f.db, route, [laterName, earlierName].map((item) => ({
    name: item.name, language: item.language, version: item.version, category: item.category, status: "approved",
    bodyVariableCount: 1, quickReplyIndices: [],
  })), start);
  const different = await f.publish({ eventType: "task_action_required", data: { action: "review" }, priority: "action_required" });
  await f.tick();
  await state(f, different.id, "held", "template_unavailable");
  assert.equal(f.sends.length, 0);
  const matching = await f.publish();
  await f.tick();
  const selected = f.sends[0].eligibility;
  assert.ok(selected.mode === "template");
  assert.equal(selected.template.name, earlierName.name);
  await state(f, matching.id, "accepted");
}));

test("repair: signed global STOP cancels queued legacy notifications and blocks new ones", () => withDb(async (f) => {
  const activation = { alertsEnabled: true, privacyFulfilmentComplete: true, templateApproved: true, exactTargetCertified: true };
  await setBuyerNotificationConsent(f.db, { buyerId: f.participantId, purpose: "checkout_reminder",
    granted: true, templateName: "checkout_fixture", templateVersion: "1" });
  const input = { buyerId: f.participantId, activation, now: start, fact: {
    triggerType: "quote_expiry" as const, cartId: "fixture-cart", quoteId: "fixture-quote", expiresAt: shift(start, minute),
  } };
  const pending = await scheduleRetentionAlert(f.db, input);
  const queued = await queueDueRetentionAlert(f.db, { deliveryId: pending.delivery!.id, provider: "meta", activation, now: start });
  await f.inbound(start, { body: "unsubscribe" });
  const command = await getOutboxCommand(f.db, queued.delivery.outboxCommandId!);
  assert.equal(command.status, "cancelled");
  assert.deepEqual((await scheduleRetentionAlert(f.db, { ...input, fact: { ...input.fact, quoteId: "later-quote" } })).blockedReasons,
    ["purpose_specific_consent_missing"]);
  assert.equal((await f.tick()).outbox, undefined);
  assert.equal(f.sends.length, 0);
}));

test("repair: digest scheduling keeps languages separate and indexes the next due slot", () => withDb(async (f) => {
  await f.allow();
  f.setNow("2026-12-22T07:59:00.000Z");
  const first = await f.publish({ delivery: { mode: "daily_digest" } });
  const second = await f.publish({ delivery: { mode: "daily_digest" }, language: "fr" });
  const due = await f.db.queryOne<{ digest_due_at: Date }>("SELECT digest_due_at FROM neo_notification_intents WHERE id = $1", [first.id]);
  assert.equal(due?.digest_due_at.toISOString(), "2026-12-22T08:00:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 0);
  f.setNow("2026-12-22T08:05:00.000Z");
  await f.inbound(f.now);
  assert.equal(await sweepNotificationDigests(f.db, f.now), 2);
  await f.tick();
  await f.tick();
  assert.deepEqual(f.sends.map(({ intents }) => intents[0].language).sort(), ["en", "fr"]);
  await state(f, first.id, "accepted");
  await state(f, second.id, "accepted");
}));

test("repair: resume releases deferred sends and actions that expire in a pause stay visible", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const lateSummary = parseNotificationCommand("send my summaries at 10 pm")!;
  assert.match(await applyNotificationCommand(f.db, f.participantId, lateSummary, start), /wait until quiet hours end/);
  await setNotificationPreferences(f.db, f.participantId, { pausedUntil: shift(start, 5 * minute) });
  const expiring = await f.publish({ priority: "action_required", expiresAt: shift(start, minute) });
  const deferred = await f.publish();
  await f.tick();
  await f.tick();
  assert.equal(f.sends.length, 0);
  await state(f, expiring.id, "held", "expires_before_eligible");
  await state(f, deferred.id, "deferred", "paused");
  await applyNotificationCommand(f.db, f.participantId, parseNotificationCommand("resume")!, start);
  await f.tick();
  await state(f, deferred.id, "accepted");
  assert.equal(f.sends.length, 1);
}));

test("repair: operations can close a genuinely unknown attempt without any resend", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  f.setSend(async () => { throw new AmbiguousProviderError("Fixture lost provider response"); });
  const result = await f.tick();
  await state(f, id, "unknown", "provider_outcome_unknown");
  const operator = await operationsAdmin(f);
  await assert.rejects(closeUnknownNotification(f.db, f.sends[0].deliveryId, { actorType: "system", actorId: "other" }, "no record", start),
    /operations administrator/);
  assert.equal(await closeUnknownNotification(f.db, f.sends[0].deliveryId, operator, "no record", start), true);
  await state(f, id, "failed", "provider_outcome_unresolved");
  assert.equal((await getOutboxCommand(f.db, result.outbox!.id)).status, "dead_letter");
  await f.tick();
  assert.equal(f.sends.length, 1);
  await receiveVerifiedNotificationStatuses(f.db, [receiptFor(f, "delivered", "wamid.late-recovery")], routes, "test", start);
  await state(f, id, "delivered");
}));

test("repair: a raw interactive Stop on Homes blocks an existing non-Nigerian destination", () => withDb(async (f) => {
  const international = "+12025550145";
  const participant = (await resolveCanonicalParticipant(f.db, canonicalEntryFromVerifiedRoute(route, international)!))!.userId;
  const homesRoute = defineChannelRoute({ ...secondRoute, domain: "homes", tenantId: "neo-homes" });
  await setNotificationPurposeConsent(f.db, participant, "task_updates", true);
  const { id } = await f.publish({ participantId: participant });
  const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: homesRoute.accountId, changes: [{
    field: "messages", value: { metadata: { phone_number_id: homesRoute.addressId }, messages: [{
      from: international.slice(1), id: "wamid.homes-stop", type: "interactive",
      timestamp: String(Date.parse(start) / 1000), interactive: { type: "button_reply", button_reply: { id: "opaque-control", title: "Stop" } },
    }] },
  }] }] });
  await receiveWhatsAppCallback(f.db, { provider: meta, rawBody: raw, signature: signature(raw),
    channelRoutes: createChannelRouteDirectory(homesRoute), environment: "test", now: start, receiveApplicationStatuses: async () => false });
  await f.tick();
  assert.equal((await getNotificationActivity(f.db, participant, id))?.reasonCode, "opted_out");
  assert.equal(f.sends.length, 0);
  assert.equal(await f.db.queryOne("SELECT 1 FROM homes_participants LIMIT 1"), undefined);
}));

test("repair: an expired reservation before transport can retry safely", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const adapter = f.runtime.adapters.get(route.routeId)!;
  f.runtime.adapters = new Map([[route.routeId, {
    prepare(input) {
      f.setNow(shift(start, 31_000));
      return adapter.prepare(input);
    },
  }]]);
  const { id } = await f.publish();
  await f.tick();
  await state(f, id, "deferred", "lease_expired_before_send");
  assert.equal(f.sends.length, 0);
  f.runtime.adapters = new Map([[route.routeId, adapter]]);
  await f.tick();
  await state(f, id, "accepted");
  assert.equal(f.sends.length, 1);
}));

test("repair: an indexed due sweep skips a thousand idle digest scopes", () => withDb(async (f) => {
  const intent = f.make({ delivery: { mode: "daily_digest" } });
  await f.db.execute(
    `INSERT INTO neo_notification_intents (id, participant_id, task_id, route_id, purpose, deduplication_key,
       delivery_mode, expires_at, digest_due_at, created_at, intent)
     SELECT 'idle-' || i, $1, 'task-' || i, $2, $3, 'idle-' || i, 'daily_digest', $4, $5, $6, $7
     FROM generate_series(1, 1000) i`,
    [f.participantId, route.routeId, intent.purpose, shift(start, 2 * day), shift(start, day), start, JSON.stringify(intent)],
  );
  assert.equal(await sweepNotificationDigests(f.db, start), 0);
  assert.equal(await f.db.queryOne("SELECT 1 FROM neo_notification_deliveries LIMIT 1"), undefined);
  await f.db.execute("ANALYZE neo_notification_intents");
  const plan = await f.db.transaction(async (tx) => {
    await tx.execute("SET LOCAL enable_seqscan = off");
    return tx.query(
      `EXPLAIN SELECT participant_id FROM neo_notification_intents
       WHERE delivery_id IS NULL AND suppressed_reason IS NULL AND digest_due_at IS NOT NULL AND digest_due_at <= $1
       ORDER BY digest_due_at, ordinal LIMIT 20`, [start],
    );
  });
  assert.match(JSON.stringify(plan), /idx_neo_notification_intent_sweep/);
}));

const signedBody = (...entry: unknown[]) => JSON.stringify({ object: "whatsapp_business_account", entry });
const envelope = (messages: unknown[], addressId = route.addressId) => ({
  id: route.accountId, changes: [{ field: "messages", value: { metadata: { phone_number_id: addressId }, messages } }],
});
const textMessage = (id: string, body: string) => ({
  from: phone.slice(1), id, type: "text", timestamp: String(Date.parse(start) / 1000), text: { body },
});
// Same contract as the batch parser owned by the provider: every message, exactly as the single parser returns it.
const batchMeta = {
  ...meta,
  parseInboundWebhookBatch(raw: string) {
    const source = JSON.parse(raw);
    return source.entry.flatMap((entry: any) => entry.changes.flatMap((change: any) => change.value.messages.map((message: unknown) =>
      meta.parseInboundWebhook(signedBody({ id: entry.id, changes: [{ ...change, value: { ...change.value, messages: [message] } }] })))));
  },
};
const receiveSigned = (f: Fixture, raw: string,
  extra: Partial<Parameters<typeof receiveWhatsAppCallback>[1]> & { receiveApplicationStatuses?: () => Promise<boolean> } = {}) =>
  receiveWhatsAppCallback(f.db, {
    provider: batchMeta, rawBody: raw, signature: signature(raw), channelRoutes: routes, environment: "test", now: f.now, ...extra,
  });
const storedMessageIds = async (f: Fixture) => (await f.db.query<{ provider_event_id: string }>(
  "SELECT provider_event_id FROM inbox_events WHERE event_type = 'whatsapp_message' ORDER BY provider_event_id",
)).map((row) => row.provider_event_id.split(":")[1]);

async function heldParticipantLock(f: Fixture) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held!: () => void;
  const acquired = new Promise<void>((resolve) => { held = resolve; });
  const done = withCanonicalParticipantLock(f.db, phone, async () => { held(); await gate; });
  await acquired;
  return { release, done };
}

test("repair2: inbound NUL or lone-surrogate text is accepted and a later STOP still applies", () => withDb(async (f) => {
  await f.allow();
  for (const body of ["hi \u0000 there", "cut \ud83d"]) {
    assert.equal((await f.inbound(start, { body }))?.event.status, "pending");
  }
  const { id } = await f.publish();
  await f.tick();
  await state(f, id, "accepted");
  await f.inbound(start, { body: "STOP" });
  const later = await f.publish();
  await state(f, later.id, "suppressed", "opted_out");
}));

test("repair2: migration 186 applies over an existing inbox row with unreadable text", () => withDb(async (f) => {
  await f.db.execute("DROP TRIGGER IF EXISTS neo_notification_erased_ingress ON inbox_events");
  await f.db.execute("DROP FUNCTION IF EXISTS neo_notification_drop_erased_ingress");
  await f.db.execute("DROP INDEX IF EXISTS idx_neo_notification_verified_inbox");
  for (const table of ["ingress", "attempts", "intents", "deliveries", "templates", "permissions", "preferences", "windows"]) {
    await f.db.execute(`DROP TABLE IF EXISTS neo_notification_${table} CASCADE`);
  }
  await f.db.execute("DELETE FROM schema_migrations WHERE id = '186_neo_notifications.sql'");
  await receiveInboxEvent(f.db, {
    provider: "meta", eventType: "whatsapp_message", providerEventId: "before-186", conversationKey: "before-186",
    payload: { body: "hi \u0000 there", caption: "cut \ud83d" },
  });
  await runMigrations(f.db);
}));

test("repair2: a batched sensitive message reaches the hook unredacted and is stored redacted", () => withDb(async (f) => {
  const identity = {
    from: phone.slice(1), id: "wamid.identity", type: "interactive", timestamp: String(Date.parse(start) / 1000),
    interactive: { type: "nfm_reply", nfm_reply: { name: "flow", body: "Sent",
      response_json: JSON.stringify({ flow_key: "seller_identity", nin: "12345678901", flow_token: "fixture-token" }) } },
  };
  const seen: unknown[] = [];
  await receiveSigned(f, signedBody(envelope([textMessage("wamid.hello", "Hello"), identity])), {
    prepareSensitiveEvent: async (event) => { seen.push(event.flowResponse?.nin); return event; },
  });
  assert.deepEqual(seen, [undefined, "12345678901"]);
  assert.deepEqual(await storedMessageIds(f), ["wamid.hello", "wamid.identity"]);
  const stored = await f.db.query<{ payload_json: string }>("SELECT payload_json FROM inbox_events");
  assert.ok(stored.every((row) => !row.payload_json.includes("12345678901")));
}));

for (const order of ["bad-first", "good-first"] as const) {
  test(`repair2: an unregistered number does not drop the valid messages in a batch (${order})`, () => withDb(async (f) => {
    await f.allow();
    const good = envelope([textMessage("wamid.stop", "STOP")]);
    const bad = envelope([textMessage("wamid.unrouted", "Hello")], "not-registered");
    const receipt = await receiveSigned(f, signedBody(...(order === "bad-first" ? [bad, good] : [good, bad])));
    assert.equal(receipt?.duplicate, false);
    assert.deepEqual(await storedMessageIds(f), ["wamid.stop"]);
    assert.equal((await getNotificationPreferences(f.db, f.participantId)).optedOut, true);
  }));
}

test("repair2: a batch with only unregistered numbers is still refused", () => withDb(async (f) => {
  await assert.rejects(receiveSigned(f, signedBody(envelope([textMessage("wamid.unrouted", "Hello")], "not-registered"))), /not registered/);
}));

test("repair2: one failed message stores the others and still asks for redelivery", () => withDb(async (f) => {
  const raw = signedBody(envelope([textMessage("wamid.fails", "one"), textMessage("wamid.works", "two")]));
  await assert.rejects(receiveSigned(f, raw, {
    prepareSensitiveEvent: async (event) => { if (event.body === "one") throw new Error("fixture stage failure"); return event; },
  }));
  assert.deepEqual(await storedMessageIds(f), ["wamid.works"]);
  await receiveSigned(f, raw);
  assert.deepEqual(await storedMessageIds(f), ["wamid.fails", "wamid.works"]);
}));

test("repair2: an empty verified batch is acknowledged and stores no message", () => withDb(async (f) => {
  const raw = signedBody(envelope([textMessage("wamid.unsupported", "Hello")]));
  const receipt = await receiveSigned(f, raw, { provider: { ...meta, parseInboundWebhookBatch: () => [] } as typeof meta });
  assert.equal(receipt?.event.eventType, "whatsapp_status");
  assert.deepEqual(await storedMessageIds(f), []);
}));

test("repair2: ingress never waits on the participant lock, and the stored STOP applies before a send", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  const lock = await heldParticipantLock(f);
  const messages = Promise.all(["STOP", ...Array(9).fill("Hello")].map((body) => f.inbound(start, { body })));
  const accepted = await Promise.race([messages.then(() => true), delay(8_000, false, { ref: false })]);
  lock.release();
  await Promise.all([lock.done, messages]);
  assert.equal(accepted, true);
  await f.tick();
  await state(f, id, "suppressed", "opted_out");
  assert.equal(f.sends.length, 0);
}));

test("repair2: the same message delivered twice at once is stored once", () => withDb(async (f) => {
  const receipts = await Promise.all(Array.from({ length: 4 }, () => f.inbound(start, { body: "STOP", eventId: "wamid.twice" })));
  assert.equal(receipts.filter((receipt) => !receipt!.duplicate).length, 1);
  assert.deepEqual(await storedMessageIds(f), ["wamid.twice"]);
}));

test("repair2: a choice made after a pending STOP is not undone by it", () => withDb(async (f) => {
  await f.inbound(start);
  const lock = await heldParticipantLock(f);
  const stop = f.inbound(start, { body: "STOP" });
  await Promise.race([stop, delay(5_000, undefined, { ref: false })]);
  lock.release();
  await Promise.all([lock.done, stop]);
  await setNotificationPreferences(f.db, f.participantId, { optedOut: false });
  await f.allow();
  const { id } = await f.publish();
  await f.tick();
  await state(f, id, "accepted");
}));

for (const [where, needle, code] of [
  ["delivery lookup", "FROM neo_notification_deliveries WHERE outbox_id", "57P01"],
  ["participant lookup", "FROM users WHERE id = $1 AND identity_state", "40001"],
  ["delivery lookup", "FROM neo_notification_deliveries WHERE outbox_id", "53300"],
  ["delivery lookup", "FROM neo_notification_deliveries WHERE outbox_id", "57P03"],
  ["delivery lookup", "FROM neo_notification_deliveries WHERE outbox_id", "ECONNREFUSED"],
  // The pg client raises these itself, without a code.
  ["delivery lookup", "FROM neo_notification_deliveries WHERE outbox_id", "Connection terminated unexpectedly"],
  ["participant lookup", "FROM users WHERE id = $1 AND identity_state", "Client has encountered a connection error and is not queryable"],
] as const) {
  test(`repair2: a transient ${code} at the ${where} retries instead of dead-lettering`, () => withDb(async (f) => {
    await f.allow();
    await f.inbound(start);
    const { id } = await f.publish();
    let thrown = false;
    const flaky = new Proxy(f.db, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === "queryOne") return async (sql: string, params?: unknown[]) => {
        if (!thrown && sql.includes(needle)) { thrown = true; throw code.includes(" ") ? new Error(code)
          : Object.assign(new Error("fixture database failure"), { code }); }
        return await target.queryOne(sql, params);
      };
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const pass = await runDurableWorkerOnce(f.db, {
      inbox: () => ({}), notificationsEnabled: true,
      outbox: (command) => dispatchNotification(flaky, command, f.runtime),
      afterOutboxFailure: (command) => recordNotificationQueueFailure(f.db, command, f.now),
    }, { workerId: "flaky", now: f.now, clock: () => f.now });
    assert.equal(thrown, true);
    assert.equal(pass.outbox?.status, "retry");
    f.setNow(shift(start, 5 * minute));
    await f.tick();
    await state(f, id, "accepted");
    assert.equal(f.sends.length, 1);
  }));
}

test("repair2: operators can find and close an unknown notification from the queue CLI", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const { id } = await f.publish();
  f.setSend(async () => { throw new AmbiguousProviderError("Fixture lost provider response"); });
  const pass = await f.tick();
  const operator = await operationsAdmin(f);
  const url = new URL(testPostgresDatabaseUrl());
  const here = (await f.db.queryOne<{ database: string; schema: string }>("SELECT current_database() AS database, current_schema() AS schema"))!;
  url.pathname = `/${here.database}`;
  url.searchParams.set("options", `-c search_path=${here.schema}`);
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/queue-ops.ts", ...args], {
    env: { ...process.env, APP_ENV: "test", DATABASE_URL: url.toString() },
  })).stdout);
  const commandId = pass.outbox!.id;
  assert.deepEqual((await cli("inspect")).unknownNotifications.map((item: { outboxId: string }) => item.outboxId), [commandId]);
  const preview = await cli("close-unknown", commandId);
  assert.equal(preview.available, true);
  const apply = ["close-unknown", commandId, "--apply", "--note=provider has no record", `--revision=${preview.revision}`];
  await assert.rejects(cli(...apply, "--actor=" + f.participantId), /operations administrator/);
  await cli(...apply, "--actor=" + operator.actorId);
  await state(f, id, "failed", "provider_outcome_unresolved");
  assert.equal((await getOutboxCommand(f.db, commandId)).status, "dead_letter");
  assert.deepEqual((await cli("inspect")).unknownNotifications, []);
  assert.equal(f.sends.length, 1);
}));

test("repair2: only a fresh marketing opt-in clears a provider marketing opt-out", () => withDb(async (f) => {
  await f.allow("price_drop_alerts");
  await f.inbound(start);
  const first = await f.publish({ purpose: "price_drop_alerts" });
  f.setSend(async () => ({ providerReference: "wamid.opted-out" }));
  await f.tick();
  const receipt = receiptFor(f, "failed", "wamid.opted-out");
  const raw = signedBody({ id: route.accountId, changes: [{ field: "messages", value: {
    metadata: { phone_number_id: route.addressId }, statuses: [{
      id: receipt.providerReference, recipient_id: receipt.recipient, status: receipt.status,
      biz_opaque_callback_data: receipt.callbackData, errors: [{ code: 131050 }],
    }],
  } }] });
  const deliverReceipt = () => receiveSigned(f, raw, { provider: meta, receiveApplicationStatuses: async () => false });
  await deliverReceipt();
  await state(f, first.id, "failed", "provider_delivery_failed");
  await f.inbound(start, { body: "Hello again" });
  await f.allow("task_updates");
  await state(f, (await f.publish({ purpose: "price_drop_alerts" })).id, "queued");
  await f.tick();
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).marketingOptedOut, true);

  await f.allow("price_drop_alerts");
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).marketingOptedOut, false);
  await deliverReceipt();
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).marketingOptedOut, false);
  f.setSend(async () => ({ providerReference: "wamid.after-opt-in" }));
  const fresh = await f.publish({ purpose: "price_drop_alerts" });
  await f.tick();
  await state(f, fresh.id, "accepted");
  assert.equal((await getNotificationPermission(f.db, f.participantId, "purpose", "apartment_match_alerts"))?.granted, undefined);
}));

test("repair2: stop phrases are whole messages and replies name what was turned off", () => {
  for (const body of ["please stop", "Stop, please", "Please, stop.", "opt-out", "stop alerts", "Stop all alerts!", "stop\n"]) {
    assert.deepEqual(parseNotificationCommand(body), { kind: "stop_all" }, body);
  }
  for (const body of ["Stop promotions", "Please stop promotions.", "stop promotions please"]) {
    assert.deepEqual(parseNotificationCommand(body), { kind: "stop_marketing" }, body);
  }
  for (const body of ["don't stop", "stop the search", "please stop by tomorrow", "how do I stop alerts?", "bus stop",
    "stop please stop", "stop alerts for Yaba", "stop promotions and keep the rest", "please", "stopped"]) {
    assert.equal(parseNotificationCommand(body), undefined, body);
  }
  const off = (body: string) => notificationCommandReply(parseNotificationCommand(body)!);
  assert.equal(off("stop price alerts"), "Price drop alerts are off.");
  assert.equal(off("stop apartment alerts"), "Apartment alerts are off.");
  assert.equal(off("stop scholarship alerts"), "Scholarship alerts are off.");
  assert.equal(off("stop job updates"), "Job updates are off.");
  assert.equal(off("stop task updates"), "Task updates are off.");
  assert.equal(off("stop promotions"), "Price drop, apartment and scholarship alerts are off.");
  assert.equal(notificationCommandReply({ kind: "list" }, ["price_drop_alerts", "apartment_match_alerts"]),
    "Enabled: price drop alerts, apartment match alerts.");
});

test("repair2: a signed stop-promotions message turns off marketing and keeps task updates", () => withDb(async (f) => {
  for (const purpose of ["task_updates", "price_drop_alerts", "apartment_match_alerts"] as const) await f.allow(purpose);
  await f.inbound(start, { body: "Stop promotions" });
  const granted = async (purpose: string) => (await getNotificationPermission(f.db, f.participantId, "purpose", purpose))?.granted;
  assert.equal(await granted("price_drop_alerts"), false);
  assert.equal(await granted("apartment_match_alerts"), false);
  assert.equal(await granted("task_updates"), true);
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).optedOut, false);
}));

test("repair2: moving the summary time earlier applies today, and never sends a second summary that day", () => withDb(async (f) => {
  await f.allow();
  await setNotificationPreferences(f.db, f.participantId, { digestMinute: 19 * 60 });
  f.setNow("2026-12-21T10:00:00.000Z");
  await f.publish({ delivery: { mode: "daily_digest" } });
  f.setNow("2026-12-21T18:00:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 1);
  f.setNow("2026-12-22T07:00:00.000Z");
  await applyNotificationCommand(f.db, f.participantId, parseNotificationCommand("send my summaries at 10 am")!, f.now);
  await f.publish({ delivery: { mode: "daily_digest" } });
  f.setNow("2026-12-22T08:59:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 0);
  f.setNow("2026-12-22T09:00:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 1);

  f.setNow("2026-12-22T11:00:00.000Z");
  await applyNotificationCommand(f.db, f.participantId, parseNotificationCommand("send my summaries at 7 pm")!, f.now);
  await f.publish({ delivery: { mode: "daily_digest" } });
  f.setNow("2026-12-22T18:00:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 0);
  f.setNow("2026-12-23T18:00:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 1);
}));

test("repair2: unusable participants at the head of the sweep do not starve other summaries", () => withDb(async (f) => {
  await f.allow();
  const stored = JSON.stringify({ ...f.make({ delivery: { mode: "daily_digest" } }), timezone: "Africa/Lagos" });
  await f.db.transaction(async (tx) => {
    await tx.execute("SET LOCAL session_replication_role = replica");
    await tx.execute(`INSERT INTO users (id, phone_number, roles_json, created_at, updated_at)
      SELECT 'sweep-' || i, 'legacy-' || i, '[]', $1, $1 FROM generate_series(1, 3) i`, [start]);
    await tx.execute(`INSERT INTO neo_notification_intents (id, participant_id, route_id, purpose, deduplication_key,
        delivery_mode, expires_at, digest_due_at, created_at, intent)
      SELECT 'dead-' || i, 'sweep-' || i, 'commerce-test', 'task_updates', 'dead', 'daily_digest', $2, $1, $1, $3::jsonb
      FROM generate_series(1, 3) i`, [shift(start, -day), shift(start, 5 * day), stored]);
  });
  f.setNow(shift(start, -5 * 60 * minute));
  await f.publish({ delivery: { mode: "daily_digest" } });
  f.setNow(start);
  let created = 0;
  for (let i = 0; i < 3; i += 1) created += await sweepNotificationDigests(f.db, f.now, 2);
  assert.equal(created, 1);
}));

test("repair2: erasing inbound messages removes their waiting notification rows", () => withDb(async (f) => {
  const waiting = ["+2348019600021", "+2348019600022"];
  for (const sender of waiting) await f.inbound(start, { sender });
  const rows = async () => (await f.db.query<{ phone: string }>("SELECT phone FROM neo_notification_ingress ORDER BY phone")).map((row) => row.phone);
  assert.deepEqual(await rows(), waiting);
  await f.db.execute("UPDATE inbox_events SET payload_json = '{}' WHERE conversation_key LIKE $1", [`%${waiting[1]}`]);
  assert.deepEqual(await rows(), [waiting[0]]);
  const participant = (await resolveCanonicalParticipant(f.db, canonicalEntryFromVerifiedRoute(route, waiting[0])!))!.userId;
  await eraseParticipantNotifications(f.db, participant, f.now);
  assert.deepEqual(await rows(), []);
}));

const tamperPhase = (f: Fixture, id: string, value: string) => f.db.execute(
  "UPDATE neo_notification_intents SET intent = jsonb_set(intent, '{data,phase}', to_jsonb($2::text)) WHERE id = $1", [id, value],
);
const refusals = async (f: Fixture) => (await f.db.query<{ after_snapshot: string }>(
  "SELECT after_snapshot FROM audit_logs WHERE action = 'outbound_pii_guard_triggered'",
)).map((row) => JSON.parse(row.after_snapshot).reason);

test("repair3: a sensitive template parameter is refused before the provider is called", () => withDb(async (f) => {
  await f.allow();
  const definition = { ...draft, eventTypes: [...draft.eventTypes], quickReplies: [],
    variables: [{ field: "phase" as const, maxLength: 32, sensitivity: "public" as const }] };
  await proposeNotificationTemplate(f.db, route, definition);
  await saveNotificationTemplateSnapshot(f.db, route, [{ name: definition.name, language: definition.language, version: 1,
    category: "utility", status: "approved", bodyVariableCount: 1, quickReplyIndices: [] }], start);
  let calls = 0;
  f.runtime.adapters = new Map([[route.routeId, createNotificationWhatsAppAdapter({
    ...meta, prepareMessageSend: undefined, async sendMessage() { calls += 1; return { providerMessageId: "wamid.leak", status: "sent" as const, rawPayload: {} }; },
  })]]);
  const { id } = await f.publish();
  await tamperPhase(f, id, otherPhone);
  await f.tick();
  assert.equal(calls, 0);
  await state(f, id, "suppressed", "disclosure_blocked");
  assert.deepEqual(await refusals(f), ["field_outside_purpose"]);
}));

test("repair3: free text in an outbound body is refused before the provider is called", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  let calls = 0;
  f.runtime.adapters = new Map([[route.routeId, { prepare: () => ({
    content: { body: `Call ${otherPhone} about your viewing.`, parameters: [] },
    async send() { calls += 1; return { providerReference: "wamid.leak" }; },
  }) }]]);
  const { id } = await f.publish();
  await f.tick();
  assert.equal(calls, 0);
  await state(f, id, "suppressed", "disclosure_blocked");
  assert.deepEqual(await refusals(f), ["field_outside_purpose"]);
}));

test("repair3: a stored sensitive value is refused before a digest is enqueued", () => withDb(async (f) => {
  await f.allow();
  f.setNow("2026-12-22T07:00:00.000Z");
  const { id } = await f.publish({ delivery: { mode: "daily_digest" } });
  await tamperPhase(f, id, "6.5244, 3.3792");
  f.setNow("2026-12-22T08:05:00.000Z");
  assert.equal(await sweepNotificationDigests(f.db, f.now), 0);
  await state(f, id, "suppressed", "disclosure_blocked");
  assert.equal(await f.db.queryOne("SELECT 1 FROM outbox_commands WHERE command_type = 'neo_notification'"), undefined);
}));

test("repair4: a paused task holds its notifications until resumed, except the one about the pause", () => withDb(async (f) => {
  await f.allow();
  await f.inbound(start);
  const task = await createNeoTask(f.db, f.actor, {
    requestId: randomUUID(), purpose: "Check a fixture", definition: { version: 1, completion: { kind: "verified_fact" } },
  }, start);
  const drain = async () => { for (let round = 0; round < 4; round += 1) await f.tick(); };
  const queued = await f.publish({ taskId: task.id });
  const scheduled = await f.publish({ taskId: task.id, delivery: { mode: "scheduled", at: shift(start, minute) } });
  const paused = await transitionNeoTask(f.db, f.actor, {
    taskId: task.id, expectedVersion: task.version, requestId: randomUUID(), action: { operation: "pause" },
  }, start);
  const review = { taskId: task.id, eventType: "task_action_required", data: { action: "review" }, priority: "action_required" } as const;
  const unrelated = await f.publish(review);
  const aboutPause = await f.publish({ ...review, aboutPause: true });

  f.setNow(shift(start, minute));
  await drain();
  await state(f, aboutPause.id, "accepted");
  for (const held of [queued, scheduled, unrelated]) await state(f, held.id, "deferred", "task_paused");
  f.setNow(shift(start, day));
  await drain();
  assert.equal(f.sends.length, 1);

  await transitionNeoTask(f.db, f.actor, {
    taskId: task.id, expectedVersion: paused.version, requestId: randomUUID(), action: { operation: "resume" },
  }, f.now);
  await f.inbound(f.now);
  await setNotificationPreferences(f.db, f.participantId, { dailyCap: 10 });
  f.setNow(shift(f.now, minute));
  await drain();
  for (const released of [queued, scheduled, unrelated]) await state(f, released.id, "accepted");
  assert.equal(f.sends.length, 4);
}));

test("repair4: only an immediate action-required task message can be marked as about the pause", () => withDb(async (f) => {
  await f.allow();
  const task = await createNeoTask(f.db, f.actor, {
    requestId: randomUUID(), purpose: "Check a fixture", definition: { version: 1, completion: { kind: "verified_fact" } },
  }, start);
  const review = { eventType: "task_action_required", data: { action: "review" }, priority: "action_required", aboutPause: true } as const;
  for (const patch of [
    { ...review }, { ...review, taskId: task.id, delivery: { mode: "daily_digest" } as const },
    { taskId: task.id, aboutPause: true } as const,
  ]) await assert.rejects(f.publish(patch), /Invalid notification intent/);
}));

test("opt-in: a later signed message lifts a STOP without restoring any purpose grant", () => withDb(async (f) => {
  await f.allow();
  await setBuyerNotificationConsent(f.db, {
    buyerId: f.participantId, purpose: "price_alert", granted: true, templateName: "fixture", templateVersion: "1",
  });
  await f.inbound(start, { body: "STOP" });
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).optedOut, true);
  f.setNow(shift(start, minute));
  await f.inbound(shift(start, minute), { body: "start" });
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).optedOut, true);
  await f.inbound(shift(start, minute), { body: "Start notifications." });
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).optedOut, false);
  assert.deepEqual(await f.db.queryOne("SELECT status FROM buyer_notification_consents WHERE buyer_id = $1", [f.participantId]), { status: "withdrawn" });
  const ungranted = await f.publish();
  await f.tick();
  await state(f, ungranted.id, "suppressed", "consent_required");
  await f.allow();
  const { id } = await f.publish();
  await f.tick();
  await state(f, id, "accepted");
}));

test("opt-in: an opt-in dated before the latest STOP does not override it", () => withDb(async (f) => {
  await f.inbound(shift(start, -day), { body: "hello" });
  await f.inbound(start, { body: "STOP" });
  await f.inbound(shift(start, -minute), { body: "START NOTIFICATIONS" });
  await applyNotificationCommand(f.db, f.participantId, parseNotificationCommand("subscribe")!, start);
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).optedOut, true);
  f.setNow(shift(start, minute));
  await f.inbound(shift(start, minute), { body: "subscribe" });
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).optedOut, false);
}));

test("a free-form item alert carries its public link in the text, not in the checked copy", async () => {
  const sent: { body: string; messageType: string }[] = [];
  const adapter = createNotificationWhatsAppAdapter({ name: "mock", async sendMessage(message: { body: string; messageType: string }) {
    sent.push(message); return { providerMessageId: "wamid.link" };
  } } as never);
  const prepared = adapter.prepare({ attemptId: "attempt", deliveryId: "delivery", toPhoneNumber: "+2348100000000",
    route: { routeId: "r", accountId: "a", addressId: "n" } as never, itemLink: "https://neo.example/i/abc",
    intents: [{ eventType: "item_match", correlationId: "trace", data: { count: 1, reference: "x" } } as never],
    eligibility: { mode: "in_session" } });
  await prepared.send();
  assert.equal(sent[0]!.messageType, "text");
  assert.equal(sent[0]!.body, "A matching item is available. Check availability on Neo.\nhttps://neo.example/i/abc");
  assert.equal(prepared.content.body, "A matching item is available. Check availability on Neo.");
});
