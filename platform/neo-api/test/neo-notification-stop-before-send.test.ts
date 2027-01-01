import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createNeoTask, transitionNeoTask } from "../src/neo-core/tasks";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { receiveInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import type { NotificationIntent } from "../src/shared/notifications/contract";
import { dispatchNotification, recordNotificationQueueFailure, type NotificationRuntime } from "../src/shared/notifications/dispatch";
import {
  notificationRouteBinding, parseNotificationCommand, recordNotificationIngress, recordProviderMarketingOptOut, setNotificationPause,
  setNotificationPreferences, setNotificationPurposeConsent, syncNotificationInbox,
} from "../src/shared/notifications/preferences";
import { reminderDeliveryStatus } from "../src/shared/notifications/reminders";
import { getNotificationActivity, publishNotificationIntent } from "../src/shared/notifications/store";
import { createNotificationWhatsAppAdapter } from "../src/shared/notifications/whatsapp";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createCertifiedWhatsAppProvider, recordProviderCertification, requiredCertificationChecks } from "../src/shared/provider-certification";
import { observeWhatsAppProvider } from "../src/shared/provider-operations";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";
import "./support/block-network";

// The whole ordinary path runs: queue, dispatcher, WhatsApp adapter, send guard and Meta provider. Only the HTTP call is replaced.
const hour = 3_600_000;
const phone = "+2348019700021";
const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-stop", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019700001", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
type Kind = "reminder" | "task update" | "property alert";
/** What each notice is sent for, and two ways to stop it. */
const kinds = {
  "reminder": { purpose: "task_updates", stops: ["STOP", "stop task updates"] },
  "task update": { purpose: "task_updates", stops: ["STOP", "stop task updates"] },
  "property alert": { purpose: "apartment_match_alerts", stops: ["STOP", "stop promotions"] },
} as const;

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function withDb(t: TestContext, action: (f: Fixture) => Promise<void>) {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    await action(await fixture(t, db));
  } finally {
    await db.close();
  }
}

async function fixture(t: TestContext, db: AppDatabase) {
  const actor = { kind: "participant" as const, context: canonicalEntryFromVerifiedRoute(route, phone)! };
  const participantId = (await resolveCanonicalParticipant(db, actor.context))!.userId;
  const at = new Date().toISOString();
  const target = { environment: "test", provider: "meta" as const, capability: "whatsapp" as const, adapterVersion: "test",
    callbackUrl: "https://example.invalid/webhooks/whatsapp", credentialVersion: "v1" };
  await recordProviderCertification(db, {
    actor: { actorType: "system", actorId: "fixture" }, target, idempotencyKey: randomUUID(),
    startedAt: at, completedAt: at, expiresAt: new Date(Date.now() + hour).toISOString(),
    checks: requiredCertificationChecks("whatsapp").map(name => ({ name, status: "passed", observedAt: at, evidence: { drill: name } })),
  });
  await db.execute(
    "INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1, $2, $3, $4)",
    [participantId, route.routeId, notificationRouteBinding(route), at]);
  for (const purpose of ["task_updates", "apartment_match_alerts"] as const) await setNotificationPurposeConsent(db, participantId, purpose, true);
  // Quiet hours and the daily cap are not what these tests are about.
  await setNotificationPreferences(db, participantId, { quietFrom: 0, quietTo: 0, dailyCap: 20 });

  // `at` runs once: while the guard reads its certification, or while the HTTP call is open.
  const now = { guard: undefined as (() => Promise<unknown>) | undefined, call: undefined as (() => Promise<unknown>) | undefined };
  const seen = { guard: 0, changed: 0, calls: [] as number[], bodies: [] as string[] };
  const change = async (run: () => Promise<unknown>) => { await run(); seen.changed = performance.now(); };
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: { body: string }) => {
    seen.calls.push(performance.now());
    seen.bodies.push(init.body);
    const during = now.call;
    now.call = undefined;
    if (during) await change(during);
    return new Response(JSON.stringify({ messages: [{ id: `wamid.${randomUUID()}` }] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const queryOne = db.queryOne.bind(db);
  db.queryOne = (async (sql: string, params?: unknown[]) => {
    if (sql.includes("FROM provider_certification_runs r")) {
      seen.guard ||= performance.now();
      const during = now.guard;
      now.guard = undefined;
      if (during) await change(during);
    }
    return await queryOne(sql, params);
  }) as typeof db.queryOne;

  const meta = createMetaWhatsAppProvider({ appSecret: "fake", accessToken: "fake", phoneNumberId: route.addressId });
  const provider = createCertifiedWhatsAppProvider(db, observeWhatsAppProvider(meta), { required: true, target });
  let late = 0;
  const runtime: NotificationRuntime = {
    enabled: true, environment: "test", routes: new Map([[route.routeId, route]]),
    adapters: new Map([[route.routeId, createNotificationWhatsAppAdapter(provider)]]),
    clock: () => new Date(Date.now() + late).toISOString(), sendStillFree: async () => true,
    sessionOnly: (intent) => intent.eventType === "property_match",
  };
  const publish = async (kind: Kind, patch: Partial<NotificationIntent> = {}) => {
    const occurrenceId = randomUUID();
    const { id } = await publishNotificationIntent(db, {
      version: 1, participantId, routeId: route.routeId, purpose: kinds[kind].purpose, delivery: { mode: "immediate" }, language: "en",
      cost: { estimatedMinor: 0, currency: "NGN" }, correlationId: randomUUID(), expiresAt: new Date(Date.now() + 12 * hour).toISOString(),
      ...(kind === "reminder"
        ? { eventType: "reminder", data: { text: "Drink water", version: 2 }, priority: "action_required", sensitivity: "private",
          deduplicationKey: `reminder:${occurrenceId}`, supersedeKey: `reminder:${randomUUID()}` }
        : kind === "property alert" ? { eventType: "property_match", data: { reference: randomUUID() }, priority: "normal", sensitivity: "private", deduplicationKey: randomUUID() }
        : { eventType: "task_progress", data: { phase: "completed", count: 1 }, priority: "normal", sensitivity: "public", deduplicationKey: randomUUID() }),
      ...patch,
    } as NotificationIntent);
    return async () => {
      const row = kind === "reminder" ? await reminderDeliveryStatus(db, { participantId, occurrenceId }) : await getNotificationActivity(db, participantId, id);
      return [row?.state, row?.reasonCode ?? null];
    };
  };
  const tick = (now?: string) => runDurableWorkerOnce(db, {
    inbox: () => ({}), notificationsEnabled: true, outbox: (command) => dispatchNotification(db, command, runtime),
    afterOutboxFailure: (command) => recordNotificationQueueFailure(db, command, now ?? new Date().toISOString()),
  }, { now });
  /** A message as the webhook stores it. `apply` also applies it, as the webhook does when the person's lock is free. */
  const receive = AsyncResource.bind(async (body: string, apply = false) => {
    const eventId = randomUUID();
    await db.transaction(async (tx) => {
      const { event } = await receiveInboxEvent(tx, {
        provider: "mock", eventType: "whatsapp_message", providerEventId: `${route.routeId}:${eventId}`,
        conversationKey: `whatsapp:${phone}`, occurredAt: new Date().toISOString(), payload: { body },
      });
      await recordNotificationIngress(tx, event, { phone, routeId: route.routeId, routeBinding: notificationRouteBinding(route),
        occurredAt: event.createdAt, command: parseNotificationCommand(body) as never });
    });
    if (apply) await db.transaction((tx) => syncNotificationInbox(tx, participantId, phone));
  });
  /** Lets the put-back notice run again, after the worker has taken the stored message. */
  const settle = async () => {
    for (const ahead of [60_000, 61_000, 62_000]) await tick(new Date(Date.now() + ahead).toISOString());
  };
  const timing = () => `guard read at 0 ms, STOP committed at ${(seen.changed - seen.guard).toFixed(1)} ms, ${seen.calls.length} provider call(s)`
    + (seen.calls.length ? ` at ${seen.calls.map((call) => (call - seen.guard).toFixed(1)).join(", ")} ms` : "");
  return { db, actor, runtime, participantId, now, seen, publish, tick, receive, settle, timing, setLate(ms: number) { late = ms; } };
}

for (const kind of Object.keys(kinds) as Kind[]) {
  test(`${kind}: without a STOP it is sent once`, (t) => withDb(t, async (f) => {
    const status = await f.publish(kind);
    await f.tick();
    await f.settle();
    t.diagnostic(f.timing());
    assert.deepEqual(await status(), ["accepted", null]);
    assert.equal(f.seen.calls.length, 1);
  }));

  for (const stop of kinds[kind].stops) {
    test(`${kind}: ${stop} before the send is prepared prevents it`, (t) => withDb(t, async (f) => {
      const status = await f.publish(kind);
      await f.receive(stop);
      await f.tick();
      await f.settle();
      assert.equal(f.seen.calls.length, 0);
      assert.equal((await status())[0], "suppressed");
    }));

    for (const applied of [false, true]) {
      test(`${kind}: ${stop} ${applied ? "applied" : "stored"} while the send guard reads prevents the send`, (t) => withDb(t, async (f) => {
        const status = await f.publish(kind);
        f.now.guard = () => f.receive(stop, applied);
        await f.tick();
        t.diagnostic(f.timing());
        assert.ok(f.seen.changed);
        assert.equal(f.seen.calls.length, 0);
        await f.settle();
        assert.equal(f.seen.calls.length, 0);
        assert.equal((await status())[0], "suppressed");
      }));
    }
  }

  test(`${kind}: a STOP that arrives once the provider call is open does not recall it, and stops the next one`, (t) => withDb(t, async (f) => {
    const status = await f.publish(kind);
    f.now.call = () => f.receive("STOP", true);
    await f.tick();
    t.diagnostic(f.timing());
    assert.deepEqual(await status(), ["accepted", null]);
    assert.equal(f.seen.calls.length, 1);
    const next = await f.publish(kind).catch(() => undefined);
    await f.settle();
    assert.equal(f.seen.calls.length, 1);
    if (next) assert.equal((await next())[0], "suppressed");
  }));

  const held = {
    "a pause": (f: Fixture) => setNotificationPause(f.db, f.participantId, { purpose: kinds[kind].purpose }, new Date(Date.now() + hour).toISOString()),
    "the end of the worker's lease": async (f: Fixture) => { f.setLate(hour); },
  };
  for (const [name, change] of Object.entries(held)) {
    test(`${kind}: ${name} while the send guard reads prevents the send`, (t) => withDb(t, async (f) => {
      const status = await f.publish(kind);
      f.now.guard = AsyncResource.bind(() => change(f));
      await f.tick();
      assert.equal(f.seen.calls.length, 0);
      assert.equal((await status())[0], "deferred");
    }));
  }

  test(`${kind}: the end of the 24 hour window while the send guard reads prevents the send`, (t) => withDb(t, async (f) => {
    // Ten seconds of the window are left and the lease is 30 seconds, so only the window ends.
    await f.db.execute("UPDATE neo_notification_windows SET last_inbound_at = $1", [new Date(Date.now() - 24 * hour + 10_000).toISOString()]);
    const status = await f.publish(kind);
    f.now.guard = async () => { f.setLate(15_000); };
    await f.tick();
    assert.equal(f.seen.calls.length, 0);
    assert.deepEqual(await status(), ["deferred", "policy_changed"]);
    await f.settle();
    assert.equal(f.seen.calls.length, 0);
    assert.equal((await status())[0], "held");
  }));
}

test("marketing: a STOP or a provider opt-out while the send guard reads prevents the send", (t) => withDb(t, async (f) => {
  for (const [change, reason] of [
    [() => recordProviderMarketingOptOut(f.db, f.participantId), "provider_opt_out"],
    [() => f.receive("STOP", true), "opted_out"],
  ] as const) {
    await f.db.execute("UPDATE neo_notification_preferences SET marketing_opted_out = FALSE WHERE participant_id = $1", [f.participantId]);
    await setNotificationPurposeConsent(f.db, f.participantId, "price_drop_alerts", true);
    const status = await f.publish("task update", { purpose: "price_drop_alerts" });
    f.now.guard = AsyncResource.bind(change);
    await f.tick();
    await f.settle();
    assert.equal(f.seen.calls.length, 0, reason);
    assert.equal((await status())[0], "suppressed");
  }
}));

test("a waiting message that is not a stop holds a reminder but not a task update", (t) => withDb(t, async (f) => {
  for (const [kind, calls] of [["reminder", 0], ["task update", 1]] as const) {
    await f.publish(kind);
    f.now.guard = () => f.receive("Hello");
    await f.tick();
    assert.equal(f.seen.calls.length, calls, kind);
    if (kind === "reminder") {
      await f.settle();
      assert.equal(f.seen.calls.length, 1, "the reminder goes once the message is read");
      f.seen.calls.length = 0;
    }
  }
}));

test("a notice taken back by another worker counts once towards the daily limit", (t) => withDb(t, async (f) => {
  await setNotificationPreferences(f.db, f.participantId, { dailyCap: 1 });
  const status = await f.publish("task update");
  f.now.guard = AsyncResource.bind(() => f.tick(new Date(Date.now() + 40_000).toISOString()));
  await f.tick();
  assert.equal(f.seen.calls.length, 0);
  assert.deepEqual(await status(), ["deferred", "check_unavailable"]);
  await f.settle();
  assert.equal(f.seen.calls.length, 1);
  assert.deepEqual(await status(), ["accepted", null]);
  const next = await f.publish("task update");
  await f.tick();
  assert.equal(f.seen.calls.length, 1);
  assert.deepEqual(await next(), ["deferred", "daily_cap"]);
}));

test("a task cancelled while the send guard reads is not reported on", (t) => withDb(t, async (f) => {
  const task = await createNeoTask(f.db, f.actor, {
    requestId: randomUUID(), purpose: "Find a phone", definition: { version: 1, completion: { kind: "verified_fact" } },
  });
  const status = await f.publish("task update", { taskId: task.id });
  f.now.guard = AsyncResource.bind(() => transitionNeoTask(f.db, f.actor, {
    taskId: task.id, expectedVersion: task.version, requestId: randomUUID(), action: { operation: "cancel" },
  }));
  await f.tick();
  await f.settle();
  assert.ok(f.seen.changed);
  assert.equal(f.seen.calls.length, 0);
  assert.equal((await status())[0], "suppressed");
}));

const dropped = () => { throw Object.assign(new Error("connection terminated"), { code: "08006" }); };
for (const [name, fail, outcome, calls] of [
  ["the guard refuses", (f: Fixture) => f.db.execute("UPDATE provider_certification_runs SET status = 'failed'"), ["held", "send_refused"], 0],
  ["the guard cannot read", () => { throw new Error("Fixture guard failure"); }, ["held", "send_refused"], 0],
  ["the connection drops for good", dropped, ["deferred", "check_unavailable"], 1],
] as const) {
  test(`a send ${name} before is known not to have left, and its money is released`, (t) => withDb(t, async (f) => {
    f.runtime.reserve = async (tx, send) => (await tx.execute(`INSERT INTO neo_cost_reservations (id, participant_id, environment, capability, provider,
        source_operation_id, attempt_id, category, budget_category, occurred_at, reserved_ngn_minor, policy_ids, soft_limit_ids)
      VALUES ($1, $2, 'test', 'notifications', 'meta', $3, $4, 'utility', 'utility', $5, 100, '{}', '{}')`,
    [randomUUID(), f.participantId, send.deliveryId, send.attemptId, send.at])).changes === 1;
    const status = await f.publish("task update");
    const again = async () => { f.now.guard = again; return await fail(f); };
    f.now.guard = AsyncResource.bind(again);
    await f.tick();
    assert.equal(f.seen.calls.length, 0);
    assert.deepEqual(await status(), outcome);
    assert.deepEqual(await f.db.query("SELECT release_reason, settled_at IS NULL AS open FROM neo_cost_reservations"),
      [{ release_reason: "not_sent", open: false }]);
    f.now.guard = undefined;
    await f.settle();
    assert.equal(f.seen.calls.length, calls, "only a dropped connection is tried again");
  }));
}
