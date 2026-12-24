import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createAppServer } from "../src/entry/dev-server";
import { createNeoTask, transitionNeoTask } from "../src/neo-core/tasks";
import type { ClosedBetaPolicy } from "../src/shared/closed-beta";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { AmbiguousProviderError, getOutboxCommand, ProviderResponseError, replayOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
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
  applyNotificationCommand, getNotificationPermission, getNotificationPreferences, parseNotificationCommand,
  setNotificationPause, setNotificationPreferences, setNotificationPurposeConsent,
} from "../src/shared/notifications/preferences";
import {
  eraseParticipantNotifications, getNotificationActivity, getNotificationActivityCounts, getNotificationOffer,
  listNotificationActivity, markNotificationActivitySeen, publishNotificationIntent, sweepNotificationDigests,
} from "../src/shared/notifications/store";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../src/shared/notifications/templates";
import { createNotificationWhatsAppAdapter, receiveVerifiedNotificationStatuses } from "../src/shared/notifications/whatsapp";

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
      return { offer: { id: input.deliveryId }, async send() { sends.push(input); return await send(); } };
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
          from: (options.sender ?? phone).slice(1), id: options.eventId ?? `wamid.${randomUUID()}`, type: "text",
          timestamp: String(Date.parse(at) / 1000), text: { body: options.body ?? "Hello" },
        }],
      } }] }],
    });
    // The base provider does not yet surface the optional #819 label.
    const provider = options.buttonText ? {
      ...meta, parseInboundWebhook: (rawBody: string) => ({ ...meta.parseInboundWebhook(rawBody), messageType: "interactive" as const, buttonText: options.buttonText }),
    } : meta;
    return await receiveWhatsAppCallback(db, {
      provider, rawBody: raw, signature: options.noSignature ? undefined : signature(raw), channelRoutes: routes,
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
      ...meta, async sendMessage() {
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
    ["neo_notification_opt_out"]);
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
  assert.equal(await closeUnknownNotification(f.db, f.sends[0].deliveryId, { actorType: "system", actorId: "operator-fixture" }, start), true);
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
