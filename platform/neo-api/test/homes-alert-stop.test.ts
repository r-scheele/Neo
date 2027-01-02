import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { confirmAndQueueHomesIntroduction, confirmHomesInterest, evaluateHomesListingMatches, queueHomesListerConsentNotification, queueHomesMatchMediaNotifications, queueHomesRentalCostChangeNotifications, stageHomesInterest, stageHomesListerConsent } from "../src/homes/homes-matching";
import { createOrResumeHomesListingDraft } from "../src/homes/homes-listings";
import { createOrResumeHomesSearchDraft, updateHomesSearch } from "../src/homes/homes-searches";
import { setHomesSearchAlertConsent } from "../src/homes/mobile-privacy-notifications/alert-consents";
import { createNeoWorkspaceBilling } from "../src/neo-core/workspace-billing";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { bindReservedConnection, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { claimNextOutboxCommand, getOutboxCommand, receiveInboxEvent, replayOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { apartmentAlertsStopped, applyVerifiedNotificationIngress, notificationRouteBinding, parseNotificationCommand, recordNotificationIngress, setNotificationPurposeConsent } from "../src/shared/notifications/preferences";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createCertifiedWhatsAppProvider, recordProviderCertification, requiredCertificationChecks } from "../src/shared/provider-certification";
import { observeWhatsAppProvider } from "../src/shared/provider-operations";
import { createRuntimeWorkerHandlers } from "../src/shared/provider-runtime";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { confirmTestBillingChange } from "./helpers/neo-billing";
import "./support/block-network";

// The real worker handler, Homes sender, send guard and Meta provider run. Only the HTTP call is replaced.
const homes = "neo-homes";
const seeker = "+2348000000402";
const hour = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "homes-primary", channel: "whatsapp", provider: "meta",
  accountId: "waba-homes", addressId: "phone-homes", tenantId: homes, domain: "homes", environment: "test",
  eventContractVersion: "neo-homes-provider-events-v1", turnContractVersion: "neo-homes-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019700002", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
const channelAddress = { businessAccountId: route.accountId, phoneNumberId: route.addressId };
type Kind = "match alert" | "rental cost change" | "lister consent" | "introduction" | "match media";
const photo = readFileSync(new URL("../assets/lab/sample-room.jpg", import.meta.url));

async function withHomes(t: TestContext, action: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, workspace?: (db: AppDatabase) => Promise<string>) {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await action(await fixture(t, db, await workspace?.(db)));
  } finally {
    await db.close();
  }
}

async function fixture(t: TestContext, db: AppDatabase, tenantId = homes) {
  const at = ago(2 * hour);
  const draft = { tenantId, sourceRouteId: route.routeId, now: at };
  const { listing } = await createOrResumeHomesListingDraft(db, { ...draft, actorId: "lister", phoneNumber: "+2348000000401", conversationIdentity: "homes:lister", sourceEventId: "listing", traceId: "listing" });
  const { subscription, participant } = await createOrResumeHomesSearchDraft(db, { ...draft, actorId: seeker, phoneNumber: seeker, conversationIdentity: "homes:seeker", sourceEventId: "search", traceId: "search" });
  const day = (days: number) => new Date(Date.now() + days * 24 * hour).toISOString().slice(0, 10);
  await db.execute(`UPDATE homes_listings SET status = 'published', apartment_type = 'Two-bedroom flat', area_label = 'Yaba, Lagos', rent_minor_units = 350000000,
    rent_period = 'annual', rent_periods_due_upfront = 1, currency = 'NGN', fees_confirmed = TRUE, availability_date = $2, published_at = $3 WHERE id = $1`, [listing.id, day(30), at]);
  await db.execute(`UPDATE homes_search_subscriptions SET status = 'active', apartment_type = 'Two-bedroom flat', area_label = 'Yaba, Lagos', max_rent_minor_units = 400000000,
    max_rent_period = 'annual', currency = 'NGN', fee_treatment = 'rent_only', move_in_start = $2, move_in_end = $3, notification_preference = 'standard',
    notification_consent = TRUE, notification_consent_at = $4, notification_consent_event_id = 'consent', activated_at = $4 WHERE id = $1`, [subscription.id, day(30), day(60), ago(hour)]);
  const { userId } = (await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute(route, seeker)!))!;

  const target = { environment: "test", provider: "meta" as const, capability: "whatsapp" as const, adapterVersion: "test",
    callbackUrl: "https://example.invalid/webhooks/whatsapp", credentialVersion: "v1" };
  const now = new Date().toISOString();
  await recordProviderCertification(db, {
    actor: { actorType: "system", actorId: "fixture" }, target, idempotencyKey: randomUUID(), startedAt: now, completedAt: now, expiresAt: new Date(Date.now() + hour).toISOString(),
    checks: requiredCertificationChecks("whatsapp").map(name => ({ name, status: "passed", observedAt: now, evidence: { drill: name } })),
  });
  // Each runs once: while the send guard reads its certification, or while the HTTP call is open.
  // What `call` returns, if anything, is Meta's answer.
  const during: { guard?: () => Promise<unknown>; call?: () => Promise<unknown> } = {};
  const seen = { guard: 0, stopped: 0, calls: [] as number[] };
  const interrupt = async (point: "guard" | "call") => {
    const run = during[point];
    delete during[point];
    if (!run) return;
    const answer = await run();
    seen.stopped = performance.now();
    return answer;
  };
  t.mock.method(globalThis, "fetch", async () => {
    seen.calls.push(performance.now());
    const answer = await interrupt("call");
    if (answer instanceof Response) return answer;
    return new Response(JSON.stringify({ messages: [{ id: `wamid.${randomUUID()}` }] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const queryOne = db.queryOne.bind(db);
  db.queryOne = (async (sql: string, params?: unknown[]) => {
    if (sql.includes("FROM provider_certification_runs r")) { seen.guard ||= performance.now(); await interrupt("guard"); }
    return await queryOne(sql, params);
  }) as typeof db.queryOne;
  const provider = createCertifiedWhatsAppProvider(db, observeWhatsAppProvider(createMetaWhatsAppProvider({
    appSecret: "fake", accessToken: "fake", phoneNumberId: route.addressId })), { required: true, target });
  const dependencies = {
    whatsappProvider: mockWhatsAppProvider, whatsappProvidersByRouteId: new Map([[route.routeId, provider]]),
    homesEnabled: true, homesMatchingEnabled: true, appUrl: "https://homes.test", identityHashSecret: "synthetic-homes-secret",
    uploadStorage: { async get() { return photo; }, async put() {}, async remove() {} },
  } as unknown as Parameters<typeof createRuntimeWorkerHandlers>[1];
  const handlers = createRuntimeWorkerHandlers(db, dependencies);

  /** A message as the webhook stores it. It can arrive well after `sentAt`. */
  const receive = AsyncResource.bind(async (body: string, apply = false, sentAt?: string) => {
    return await db.transaction(async (tx) => {
      const { event } = await receiveInboxEvent(tx, { provider: "mock", eventType: "whatsapp_message", providerEventId: `${route.routeId}:${randomUUID()}`,
        conversationKey: `whatsapp:${seeker}`, occurredAt: sentAt ?? new Date().toISOString(), payload: { body } });
      await recordNotificationIngress(tx, event, { phone: seeker, routeId: route.routeId, routeBinding: notificationRouteBinding(route),
        occurredAt: sentAt ?? event.createdAt, command: parseNotificationCommand(body) as never });
      return event;
    }).then(async (event) => {
      if (apply) await applyVerifiedNotificationIngress(db, seeker);
      return event;
    });
  });
  const queue = async (kind: Kind) => {
    const sourceEventId = randomUUID();
    const input = { tenantId, listingId: listing.id, routeId: route.routeId, channelAddress, sourceEventId, traceId: sourceEventId };
    const { eligible } = await evaluateHomesListingMatches(db, input);
    assert.equal(eligible.length, 1);
    if (kind === "match alert") return;
    await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE command_type = 'domain_notification'");
    const asked = { tenantId, seekerParticipantId: participant.id, actorId: seeker, conversationIdentity: "homes:seeker" };
    const review = await stageHomesInterest(db, { ...asked, matchId: eligible[0]!.id, sourceEventId: "review", traceId: "review", expiresAt: new Date(Date.now() + hour).toISOString() });
    const { listerParticipantId } = await confirmHomesInterest(db, { ...asked, interestId: review.interestId, token: review.token, confirmationEventId: "confirm", traceId: "confirm" });
    const pair = { tenantId, matchId: eligible[0]!.id, interestId: review.interestId, listerParticipantId };
    const sending = { routeId: route.routeId, channelAddress };
    if (kind === "lister consent") return void await queueHomesListerConsentNotification(db, { ...pair, ...sending, sourceEventId, traceId: sourceEventId });
    if (kind === "introduction") {
      const lister = { ...pair, actorId: "lister", conversationIdentity: "homes:lister" };
      const { token } = await stageHomesListerConsent(db, { ...lister, expiresAt: new Date(Date.now() + hour).toISOString() });
      assert.ok((await confirmAndQueueHomesIntroduction(db, { ...lister, token, confirmationEventId: "consent", traceId: "consent" }, sending)).allowed);
      // Both people get one. The seeker's is enough here.
      return void await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE idempotency_key = ANY(SELECT 'homes-introduction:' || id || ':' || $1 FROM homes_introductions)", [listerParticipantId]);
    }
    if (kind === "match media") {
      await db.execute("UPDATE homes_listings SET matched_media_permission = TRUE WHERE id = $1", [listing.id]);
      await db.execute(`INSERT INTO homes_listing_media (id, tenant_id, listing_id, owner_participant_id, classification, media_type, status, provider, provider_media_id,
          provider_message_id, source_event_id, original_name, content_type, byte_size, content_sha256, storage_key, created_at, approved_at)
        VALUES ('room', $1, $2, $3, 'interior', 'photo', 'approved', 'meta', 'room', 'room', 'room', 'room.jpg', 'image/jpeg', $4, $5, 'room', $6, $6)`,
      [tenantId, listing.id, listerParticipantId, photo.byteLength, createHash("sha256").update(photo).digest("hex"), at]);
      assert.equal((await queueHomesMatchMediaNotifications(db, { ...pair, ...sending, seekerParticipantId: participant.id, traceId: sourceEventId })).length, 1);
      return;
    }
    await queueHomesRentalCostChangeNotifications(db, { ...input, listingVersion: eligible[0]!.listingVersion } as never);
  };
  /** Runs what is due through the worker's own handler and returns what it recorded. */
  const deliver = async () => {
    const command = await claimNextOutboxCommand(db, "homes-stop");
    assert.ok(command, "one Homes notice is due");
    const result = await handlers.outbox(command as never) as { providerReference: string } | undefined;
    return result?.providerReference as string;
  };
  /** One full worker run, a given time from now. It claims, sends and saves like the real worker. */
  const tick = async (ms = 0, afterHandler?: () => void) => {
    const { outbox } = await runDurableWorkerOnce(db, { inbox: async () => ({}), outbox: (command) => handlers.outbox(command as never) as never },
      { workerId: `worker-${randomUUID()}`, now: new Date(Date.now() + ms).toISOString(), afterHandler });
    return outbox;
  };
  const notices = async () => await db.query<{ status: string }>(
    "SELECT status FROM outbox_commands WHERE command_type = 'domain_notification' AND status <> 'cancelled' ORDER BY ordering_sequence");
  /** Meta takes the notice and the process is gone before anything is saved: an open transaction is lost, the claim runs out. */
  const dies = async () => {
    during.call = async () => { throw new Error("the process is gone"); };
    await assert.rejects(deliver());
    assert.equal(seen.calls.length, 1);
  };
  /** The same person has a second search that fits the same home, and its alert is queued too. */
  const queueFromSecondSearch = async () => {
    await db.execute(`INSERT INTO homes_search_subscriptions SELECT (jsonb_populate_record(s, '{"id":"second-search","conversation_identity":"homes:second","source_event_id":"second","status":"active","paused_at":null}')).*
      FROM homes_search_subscriptions s WHERE s.id = $1`, [subscription.id]);
    // Simulate work queued by an older worker before it saw the first attempt. Restore its marker before any delivery.
    const previous = (await db.queryOne<{ id: string; outbox_command_id: string }>("SELECT id, outbox_command_id FROM homes_match_alerts WHERE status = 'suppressed'"))!;
    await db.execute("UPDATE homes_match_alerts SET outbox_command_id = NULL WHERE id = $1", [previous.id]);
    await evaluateHomesListingMatches(db, { tenantId, listingId: listing.id, routeId: route.routeId, channelAddress, sourceEventId: "second", traceId: "second" });
    await db.execute("UPDATE homes_match_alerts SET outbox_command_id = $1 WHERE id = $2", [previous.outbox_command_id, previous.id]);
    assert.equal((await db.query("SELECT 1 FROM homes_match_alerts")).length, 2);
  };
  const alert = () => db.queryOne<{ status: string; error_code: string | null }>("SELECT status, error_code FROM homes_match_alerts ORDER BY created_at DESC LIMIT 1");
  /** The app's own agreement route. */
  const agreeInApp = (sourceEventId: string) => setHomesSearchAlertConsent(db, {
    tenantId, participantId: participant.id, searchId: subscription.id, consent: true, sourceEventId });
  const timing = () => `STOP committed ${(seen.stopped - seen.guard).toFixed(1)} ms after the guard read began, ${seen.calls.length} provider call(s)`
    + (seen.calls.length ? ` at ${seen.calls.map((call) => (call - seen.guard).toFixed(1)).join(", ")} ms` : "");
  return { db, userId, listingId: listing.id, during, seen, receive, queue, deliver, tick, notices, dies, queueFromSecondSearch, alert, agreeInApp, dependencies, timing };
}

for (const kind of ["match alert", "rental cost change"] as const) {
  test(`${kind}: without a STOP it is sent once`, (t) => withHomes(t, async (f) => {
    await f.queue(kind);
    assert.match(await f.deliver(), /^wamid\./);
    assert.equal(f.seen.calls.length, 1);
  }));

  for (const stop of ["STOP", "stop apartment alerts", "stop promotions"]) for (const applied of [false, true]) {
    test(`${kind}: ${stop} ${applied ? "applied" : "stored"} before it is due prevents it`, (t) => withHomes(t, async (f) => {
      await f.queue(kind);
      await f.receive(stop, applied);
      assert.match(await f.deliver(), /:suppressed$/);
      assert.equal(f.seen.calls.length, 0);
      if (kind === "match alert") assert.deepEqual(await f.alert(), { status: "suppressed", error_code: "stopped" });
    }));
  }

  for (const applied of [false, true]) {
    test(`${kind}: STOP ${applied ? "applied" : "stored"} while the send guard reads prevents it`, (t) => withHomes(t, async (f) => {
      await f.queue(kind);
      f.during.guard = () => f.receive("STOP", applied);
      const reference = await f.deliver();
      t.diagnostic(f.timing());
      assert.ok(f.seen.stopped);
      assert.equal(f.seen.calls.length, 0);
      assert.match(reference, /:suppressed$/);
    }));
  }

  test(`${kind}: a STOP that arrives once the provider call is open does not recall it`, (t) => withHomes(t, async (f) => {
    await f.queue(kind);
    f.during.call = () => f.receive("STOP", true);
    assert.match(await f.deliver(), /^wamid\./);
    t.diagnostic(f.timing());
    assert.equal(f.seen.calls.length, 1);
  }));

  test(`${kind}: other stops and messages do not hold it`, (t) => withHomes(t, async (f) => {
    await f.queue(kind);
    await f.receive("stop task updates", true);
    await f.receive("Hello");
    assert.match(await f.deliver(), /^wamid\./);
    assert.equal(f.seen.calls.length, 1);
  }));
}

const stops = ["STOP", "stop apartment alerts", "stop promotions"];
for (const kind of ["match alert", "rental cost change"] as const) {
  for (const stop of stops) {
    test(`${kind}: after ${stop}, neither START nor agreeing again brings it back yet`, (t) => withHomes(t, async (f) => {
      await f.receive(stop, true, ago(60_000));
      await f.receive("START NOTIFICATIONS", true, ago(50_000));
      await f.agreeInApp("app-request");
      const yes = await f.receive("notify me", true);
      await f.db.execute("UPDATE homes_search_subscriptions SET notification_consent_at = $1, notification_consent_event_id = $2", [new Date().toISOString(), yes.id]);
      await f.queue(kind);
      assert.match(await f.deliver(), /:suppressed$/);
      assert.equal(f.seen.calls.length, 0);
    }));
  }

  // Sent as a stop, an agreement and a second stop. No order of arrival may lose the stop.
  test(`${kind}: two stops and an agreement count in any order of arrival`, (t) => withHomes(t, async (f) => {
    const sent = [["stop promotions", ago(180_000)], ["notify me", ago(120_000)], ["stop apartment alerts", ago(60_000)]] as const;
    for (const order of [[2, 0, 1], [0, 1, 2], [1, 2, 0]]) {
      await f.db.execute("DELETE FROM neo_notification_permissions");
      for (const index of order) await f.receive(sent[index]![0], true, sent[index]![1]);
      await f.receive("START NOTIFICATIONS", true);
      assert.equal(await apartmentAlertsStopped(f.db, seeker), true, order.join());
    }
    await f.queue(kind);
    assert.match(await f.deliver(), /:suppressed$/);
    assert.equal(f.seen.calls.length, 0);
  }));

  test(`${kind}: a stop is not lost behind an unrelated message and a late “notify me”`, (t) => withHomes(t, async (f) => {
    await f.receive("stop promotions", true, ago(60_000));
    await f.receive("Hello", true, ago(180_000));
    await f.receive("notify me", true, ago(120_000));
    await f.receive("START NOTIFICATIONS", true, ago(30_000));
    await f.queue(kind);
    assert.match(await f.deliver(), /:suppressed$/);
    assert.equal(f.seen.calls.length, 0);
  }));

  test(`${kind}: the same late messages do not hold it for a person who never stopped`, (t) => withHomes(t, async (f) => {
    await f.receive("Hello", true, ago(180_000));
    await f.receive("notify me", true, ago(120_000));
    await f.receive("START NOTIFICATIONS", true, ago(30_000));
    await f.queue(kind);
    assert.match(await f.deliver(), /^wamid\./);
    assert.equal(f.seen.calls.length, 1);
  }));

  test(`${kind}: with Homes matching off it is not sent`, (t) => withHomes(t, async (f) => {
    await f.queue(kind);
    f.dependencies.homesMatchingEnabled = false;
    assert.equal(await f.deliver(), undefined);
    assert.equal(f.seen.calls.length, 0);
  }));
}

test("a stop promotions saved by the previous version, which keeps no order, counts", (t) => withHomes(t, async (f) => {
  await setNotificationPurposeConsent(f.db, f.userId, "apartment_match_alerts", true);
  assert.equal(await apartmentAlertsStopped(f.db, seeker), false);
  await f.receive("stop promotions", true);
  assert.equal((await f.db.queryOne<{ saved: string | null }>("SELECT stopped_receipt_order AS saved FROM neo_notification_permissions WHERE scope_key = 'apartment_match_alerts'"))!.saved, null);
  assert.equal(await apartmentAlertsStopped(f.db, seeker), true);
}));

test("one person's stop leaves another person's alerts alone", (t) => withHomes(t, async (f) => {
  await f.receive("STOP", true);
  assert.equal(await apartmentAlertsStopped(f.db, seeker), true);
  assert.equal(await apartmentAlertsStopped(f.db, "+2348000000401"), false);
}));

// A rental cost notice is sent at most once, whatever happens to the worker that sends it.
const rental = "rental cost change";
const later = [60_000, 180_000, 600_000, 86_400_000];
const meta = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test(`${rental}: a worker that dies after Meta accepted it, before saving that, does not get it sent again`, (t) => withHomes(t, async (f) => {
  await f.queue(rental);
  // The handler returns Meta's answer and nothing saves it: the process is gone.
  assert.match(await f.deliver(), /^wamid\./);
  for (const ms of later) await f.tick(ms);
  assert.equal(f.seen.calls.length, 1);
  assert.deepEqual(await f.notices(), [{ status: "reconciling" }], "it stays visible as unknown");
}));

test(`${rental}: when saving Meta's answer fails, it is not sent again`, (t) => withHomes(t, async (f) => {
  await f.queue(rental);
  const settled = await f.tick(0, () => { throw new Error("Connection terminated unexpectedly: timeout"); });
  assert.equal(settled?.status, "reconciling");
  assert.match(settled.providerReference ?? "", /^wamid\./);
  for (const ms of later) await f.tick(ms);
  assert.equal(f.seen.calls.length, 1);
}));

test(`${rental}: a slow worker that lost its claim during the call still saves the one send`, (t) => withHomes(t, async (f) => {
  await f.queue(rental);
  f.during.call = AsyncResource.bind(async () => { assert.equal((await f.tick(60_000))?.status, "reconciling"); });
  await f.tick();
  assert.deepEqual(await f.notices(), [{ status: "completed" }]);
  for (const ms of later) await f.tick(ms);
  assert.equal(f.seen.calls.length, 1);
}));

for (const [name, answer] of [
  ["times out", () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); }],
  ["answers without a message id", () => meta(200, {})],
  ["answers 503", () => meta(503, { error: { message: "Service unavailable" } })],
  ["answers 408", () => meta(408, { error: { message: "Request timeout" } })],
  ["answers 421", () => meta(421, { error: { message: "Misdirected request" } })],
] as const) {
  test(`${rental}: when Meta ${name}, it may have arrived and is not sent again`, (t) => withHomes(t, async (f) => {
    await f.queue(rental);
    f.during.call = async () => answer();
    await f.tick();
    for (const ms of later) await f.tick(ms);
    assert.equal(f.seen.calls.length, 1);
    assert.deepEqual(await f.notices(), [{ status: "reconciling" }]);
  }));
}

test(`${rental}: a worker that dies before sending leaves it to the next one`, (t) => withHomes(t, async (f) => {
  await f.queue(rental);
  assert.ok(await claimNextOutboxCommand(f.db, "dies-at-once"));
  for (const ms of later) await f.tick(ms);
  assert.equal(f.seen.calls.length, 1);
  assert.deepEqual(await f.notices(), [{ status: "completed" }]);
}));

test(`${rental}: an unknown one stays unknown when Homes matching is switched off`, (t) => withHomes(t, async (f) => {
  await f.queue(rental);
  await f.deliver();
  (f.dependencies as { homesMatchingEnabled: boolean }).homesMatchingEnabled = false;
  for (const ms of later) await f.tick(ms);
  assert.deepEqual(await f.notices(), [{ status: "reconciling" }]);
}));

for (const [name, mark] of [["the mark cannot be saved", true], ["the last STOP check cannot be read", false]] as const) {
  test(`${rental}: when ${name}, nothing is sent and it is tried again`, (t) => withHomes(t, async (f) => {
    await f.queue(rental);
    f.during.guard = async () => {
      const own = mark ? "execute" : "queryOne";
      const original = f.db[own].bind(f.db) as (sql: string, params?: unknown[]) => Promise<never>;
      let broken = true;
      (f.db as unknown as Record<string, unknown>)[own] = async (sql: string, params?: unknown[]) => {
        if (broken && sql.includes(mark ? "SET response_json = $1 WHERE id = $2" : "i.status='expressed'")) {
          broken = false;
          throw new Error("Connection terminated unexpectedly");
        }
        return await original(sql, params);
      };
    };
    assert.equal((await f.tick())?.status, "retry");
    assert.equal(f.seen.calls.length, 0);
    for (const ms of later) await f.tick(ms);
    assert.equal(f.seen.calls.length, 1);
    assert.deepEqual(await f.notices(), [{ status: "completed" }]);
  }));
}

test(`${rental}: a STOP saved with the mark still prevents it, and no mark is left`, (t) => withHomes(t, async (f) => {
  await f.queue(rental);
  f.during.guard = async () => {
    const execute = f.db.execute.bind(f.db);
    f.db.execute = (async (sql: string, params?: unknown[]) => {
      const result = await execute(sql, params);
      if (sql.includes("SET response_json = $1 WHERE id = $2")) { f.db.execute = execute; await f.receive("STOP"); }
      return result;
    }) as typeof f.db.execute;
  };
  const settled = await f.tick();
  assert.match(settled?.providerReference ?? "", /:suppressed$/);
  assert.equal(settled?.response, undefined);
  assert.equal(f.seen.calls.length, 0);
}));

test(`${rental}: a clear temporary refusal is tried again and sent once`, (t) => withHomes(t, async (f) => {
  await f.queue(rental);
  f.during.call = async () => meta(429, { error: { message: "Rate limit hit", code: 130429 } });
  assert.equal((await f.tick())?.status, "retry");
  for (const ms of later) await f.tick(ms);
  assert.equal(f.seen.calls.length, 2, "one refused, one accepted");
  assert.deepEqual(await f.notices(), [{ status: "completed" }]);
}));

test(`${rental}: an unknown one cannot be replayed or marked unsent, and does not hold back the next change`, (t) => withHomes(t, async (f) => {
  await f.queue(rental);
  await f.deliver();
  const unknown = await f.tick(60_000);
  assert.equal(unknown?.status, "reconciling");
  const actor = { actorType: "admin", actorId: "ops" } as const;
  await assert.rejects(replayOutboxCommand(f.db, unknown.id, actor), /cannot be replayed/);
  await assert.rejects(resolveOutboxReconciliation(f.db, unknown.id, { outcome: "failed", actor, note: "Looks unsent" }), /cannot be replayed/);
  await f.db.execute("UPDATE homes_listings SET version = version + 1 WHERE id = $1", [f.listingId]);
  const { version } = (await f.db.queryOne<{ version: number }>("SELECT version FROM homes_listings WHERE id = $1", [f.listingId]))!;
  await queueHomesRentalCostChangeNotifications(f.db, { tenantId: homes, listingId: f.listingId, listingVersion: version, routeId: route.routeId, channelAddress, traceId: "next" });
  for (const ms of later) await f.tick(ms);
  assert.equal(f.seen.calls.length, 2, "one send for each change");
  assert.deepEqual(await f.notices(), [{ status: "reconciling" }, { status: "completed" }]);
  assert.equal((await getOutboxCommand(f.db, unknown.id)).providerReference, undefined);
}));

test(`${rental}: two operators who replay a refused one at the same time do not get it sent twice`, (t) => withHomes(t, async (f) => {
  await f.queue(rental);
  f.during.call = async () => meta(400, { error: { message: "Bad request", code: 1 } });
  const refused = await f.tick();
  assert.equal(refused?.status, "dead_letter");
  const actor = { actorType: "admin", actorId: "ops" } as const;
  // The slow operator has read the refused notice and not yet put it back in the queue.
  const queryOne = f.db.queryOne.bind(f.db);
  let hasRead!: () => void; let goOn!: () => void;
  const read = new Promise<void>((resolve) => { hasRead = resolve; });
  const resumed = new Promise<void>((resolve) => { goOn = resolve; });
  f.db.queryOne = (async (sql: string, params?: unknown[]) => {
    const row = await queryOne(sql, params);
    if (/FROM outbox_commands WHERE id = /.test(sql) && f.db.queryOne !== queryOne) { f.db.queryOne = queryOne; hasRead(); await resumed; }
    return row;
  }) as typeof f.db.queryOne;
  const slow = replayOutboxCommand(f.db, refused.id, actor);
  await read;
  // The fast one replays it meanwhile. Meta takes it, but its answer never comes.
  const fast = replayOutboxCommand(f.db, refused.id, actor).then(async () => {
    f.during.call = async () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); };
    await f.tick();
  });
  const settled = Promise.allSettled([slow, fast]);
  // Go on only when the fast one is done, or is waiting for the slow one's lock.
  let done = false;
  void fast.catch(() => undefined).finally(() => { done = true; });
  while (!done && !await f.db.queryOne("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%outbox_commands%FOR UPDATE%'")) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  goOn();
  const results = await settled;
  f.during.call ??= async () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); };
  for (const ms of later) await f.tick(ms);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1, "only one replay counts");
  assert.equal(f.seen.calls.length, 2, "one refused, one that may have arrived");
  assert.deepEqual(await f.notices(), [{ status: "reconciling" }]);
}));

// The other Homes notices follow the same rule.
for (const kind of ["match alert", "lister consent", "introduction", "match media"] as const) {
  test(`${kind}: a worker that dies after Meta accepted it does not get it sent again`, (t) => withHomes(t, async (f) => {
    await f.queue(kind);
    await f.dies();
    for (const ms of later) await f.tick(ms);
    assert.equal(f.seen.calls.length, 1);
    assert.deepEqual(await f.notices(), [{ status: "reconciling" }], "it stays visible as unknown");
  }));

  test(`${kind}: when Meta times out or saving its answer fails, it is not sent again`, (t) => withHomes(t, async (f) => {
    await f.queue(kind);
    f.during.call = async () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); };
    assert.equal((await f.tick())?.status, "reconciling");
    for (const ms of later) await f.tick(ms);
    assert.equal(f.seen.calls.length, 1);
    await f.db.execute("UPDATE outbox_commands SET status = 'pending', response_json = NULL, attempts = 0, next_attempt_at = created_at WHERE status = 'reconciling'");
    assert.equal((await f.tick(0, () => { throw new Error("Connection terminated unexpectedly: timeout"); }))?.status, "reconciling");
    for (const ms of later) await f.tick(ms);
    assert.equal(f.seen.calls.length, 2, "one for each of the two cases");
  }));

  test(`${kind}: one that was never sent or clearly refused is still sent once`, (t) => withHomes(t, async (f) => {
    await f.queue(kind);
    assert.ok(await claimNextOutboxCommand(f.db, "dies-at-once"));
    f.during.call = async () => meta(429, { error: { message: "Rate limit hit", code: 130429 } });
    assert.equal((await f.tick(60_000))?.status, "retry");
    for (const ms of later.slice(1)) await f.tick(ms);
    assert.equal(f.seen.calls.length, 2, "one refused, one accepted");
    assert.deepEqual(await f.notices(), [{ status: "completed" }]);
  }));
}

const delivery = (f: Awaited<ReturnType<typeof fixture>>) => f.db.query(
  "SELECT status, error_code, delivered_at IS NOT NULL AS delivered, provider_reference_hash IS NOT NULL AS referenced FROM homes_match_alerts");

test("match alert: after that crash its delivery record claims nothing, and the same home is not alerted again", (t) => withHomes(t, async (f) => {
  await f.queue("match alert");
  await f.dies();
  for (const ms of later) await f.tick(ms);
  assert.deepEqual(await delivery(f), [{ status: "pending", error_code: null, delivered: false, referenced: false }]);
  await f.queue("match alert");
  for (const ms of later) await f.tick(ms);
  assert.equal(f.seen.calls.length, 1);
  assert.equal((await delivery(f)).length, 1, "no second alert is created");
}));

const editSearch = async (f: Awaited<ReturnType<typeof fixture>>) => {
  const search = (await f.db.queryOne<{ id: string; participant_id: string; version: number }>("SELECT id, participant_id, version FROM homes_search_subscriptions"))!;
  await updateHomesSearch(f.db, { tenantId: homes, participantId: search.participant_id, subscriptionId: search.id, actorId: seeker, conversationIdentity: "homes:seeker", expectedVersion: search.version,
    sourceEventId: "edit", traceId: "edit", maxRentMinorUnits: 390000000, maxRentPeriod: "annual" });
  assert.equal((await f.alert())?.status, "suppressed");
};

// An edit hides the first alert, so the same home can be queued again, here from another search of the same person.
for (const [when, settled] of [["at once", false], ["after it is known to be lost", true]] as const) test(`match alert: one that may have arrived still counts when its search is edited ${when}`, (t) => withHomes(t, async (f) => {
  await f.queue("match alert");
  await f.dies();
  if (settled) await f.tick(60_000);
  await editSearch(f);
  await f.queueFromSecondSearch();
  for (const ms of [0, ...later, ...later]) await f.tick(ms);
  assert.equal(f.seen.calls.length, 1);
}));

for (const message of ["deadlock detected", "Connection terminated due to connection timeout"]) {
  test(`match alert: after that crash, a worker that cannot read the delivery (${message}) leaves it unknown`, (t) => withHomes(t, async (f) => {
    await f.queue("match alert");
    await f.dies();
    const queryOne = f.db.queryOne.bind(f.db);
    let failed = 0;
    f.db.queryOne = (async (sql: string, params?: unknown[]) => {
      if (!failed && sql.includes("FROM homes_match_alerts") && sql.includes("status = 'delivered'")) { failed++; throw new Error(message); }
      return await queryOne(sql, params);
    }) as typeof f.db.queryOne;
    assert.equal((await f.tick(60_000))?.status, "reconciling", "not failed, and not waiting for another try");
    assert.equal(failed, 1);
    await editSearch(f);
    await f.queueFromSecondSearch();
    for (const ms of later) await f.tick(ms);
    assert.equal(f.seen.calls.length, 1);
  }));
}

test("lister consent: a mark that cannot be saved in time is given up, and its connection is free again", { timeout: 60_000 }, (t) => withHomes(t, async (f) => {
  await f.queue("lister consent");
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held: Promise<unknown> | undefined;
  // Somebody else holds the command from before the mark until the end of the test.
  f.during.guard = AsyncResource.bind(() => new Promise<void>((resolve, reject) => {
    held = f.db.transaction(async (tx) => {
      await tx.queryOne("SELECT id FROM outbox_commands WHERE command_type = 'domain_notification' AND status = 'processing' FOR UPDATE");
      resolve();
      await released;
    });
    held.catch(reject);
  }));
  const reserved = bindReservedConnection(() => f.db.transaction((tx) => tx.queryOne("SELECT 1 AS free")), 3_000);
  try {
    await assert.rejects(f.deliver(), /Nothing was sent/);
    assert.deepEqual(await reserved(), { free: 1 }, "other notices can use the connection while the command is still held");
  } finally {
    release();
    await held;
  }
  assert.equal(f.seen.calls.length, 0);
  assert.equal((await f.db.queryOne<{ response_json: string | null }>("SELECT response_json FROM outbox_commands WHERE status = 'processing'"))?.response_json, null, "and it is not saved late");
}));

test("match alert: when the delivery cannot be saved after Meta took it, it is not sent again", (t) => withHomes(t, async (f) => {
  await f.queue("match alert");
  const execute = f.db.execute.bind(f.db);
  f.db.execute = (async (sql: string, params?: unknown[]) => {
    if (sql.includes("SET status = 'delivered'")) throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    return await execute(sql, params);
  }) as typeof f.db.execute;
  const command = await f.tick();
  assert.equal(command?.status, "reconciling");
  assert.match(command?.providerReference ?? "", /^wamid\./, "Meta's reference is kept for whoever looks into it");
  for (const ms of later) await f.tick(ms);
  assert.equal(f.seen.calls.length, 1);
}));

test("match alert: a worker that dies once the delivery is saved leaves only the command to finish", (t) => withHomes(t, async (f) => {
  await f.queue("match alert");
  assert.match(await f.deliver(), /^wamid\./);
  for (const ms of later) await f.tick(ms);
  assert.equal(f.seen.calls.length, 1);
  assert.deepEqual(await delivery(f), [{ status: "delivered", error_code: null, delivered: true, referenced: true }]);
  assert.deepEqual(await f.notices(), [{ status: "completed" }]);
}));

test("match alert: the message allowance is used once, also after that crash", (t) => {
  let workspaceId = "";
  const usage = (f: Awaited<ReturnType<typeof fixture>>) => f.db.query<{ operation_id: string }>(
    "SELECT operation_id FROM neo_billing_usage_events WHERE workspace_id = $1 AND metric = 'messages'", [workspaceId]);
  return withHomes(t, async (f) => {
    await f.queue("match alert");
    await f.dies();
    assert.equal((await usage(f)).length, 1, "Meta has it, so it counts");
    for (const ms of later) await f.tick(ms);
    assert.equal((await usage(f)).length, 1);
    assert.equal(f.seen.calls.length, 1);
  }, async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348000000400", name: "Homes Workspace Owner", roles: ["merchant_owner"] });
    workspaceId = (await createNeoWorkspace(db, { actorUserId: owner.id, name: "Homes Workspace", environment: "test" })).id;
    await db.execute("INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits) VALUES ('homes-v1', 'homes', 1, 'Homes', '{\"messages\":5}')");
    await confirmTestBillingChange(createNeoWorkspaceBilling(db), { workspaceId, actorUserId: owner.id, operationId: "activate",
      transition: { kind: "activate", planVersionId: "homes-v1", period: { startsAt: ago(hour), endsAt: new Date(Date.now() + 48 * hour).toISOString() } } });
    return workspaceId;
  });
});

test("lister consent: an unknown one does not hold back the introduction that follows", (t) => withHomes(t, async (f) => {
  await f.queue("lister consent");
  await f.dies();
  await f.tick(60_000);
  const { match_id, interest_id, lister_participant_id } = (await f.db.queryOne<{ match_id: string; interest_id: string; lister_participant_id: string }>(
    "SELECT i.match_id, i.id AS interest_id, m.lister_participant_id FROM homes_interests i JOIN homes_matches m ON m.id = i.match_id"))!;
  const lister = { tenantId: homes, matchId: match_id, interestId: interest_id, listerParticipantId: lister_participant_id, actorId: "lister", conversationIdentity: "homes:lister" };
  const { token } = await stageHomesListerConsent(f.db, { ...lister, expiresAt: new Date(Date.now() + hour).toISOString() });
  await confirmAndQueueHomesIntroduction(f.db, { ...lister, token, confirmationEventId: "consent", traceId: "consent" }, { routeId: route.routeId, channelAddress });
  for (const ms of [...later, ...later]) await f.tick(ms);
  assert.deepEqual(await f.notices(), [{ status: "reconciling" }, { status: "completed" }, { status: "completed" }]);
  assert.equal(f.seen.calls.length, 3);
}));
