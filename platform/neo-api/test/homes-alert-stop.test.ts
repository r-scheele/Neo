import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { confirmHomesInterest, evaluateHomesListingMatches, queueHomesRentalCostChangeNotifications, stageHomesInterest } from "../src/homes/homes-matching";
import { createOrResumeHomesListingDraft } from "../src/homes/homes-listings";
import { createOrResumeHomesSearchDraft } from "../src/homes/homes-searches";
import { setHomesSearchAlertConsent } from "../src/homes/mobile-privacy-notifications/alert-consents";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { claimNextOutboxCommand, receiveInboxEvent } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { apartmentAlertsStopped, applyVerifiedNotificationIngress, notificationRouteBinding, parseNotificationCommand, recordNotificationIngress, setNotificationPurposeConsent } from "../src/shared/notifications/preferences";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createCertifiedWhatsAppProvider, recordProviderCertification, requiredCertificationChecks } from "../src/shared/provider-certification";
import { observeWhatsAppProvider } from "../src/shared/provider-operations";
import { createRuntimeWorkerHandlers } from "../src/shared/provider-runtime";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import "./support/block-network";

// The real worker handler, Homes sender, send guard and Meta provider run. Only the HTTP call is replaced.
const tenantId = "neo-homes";
const seeker = "+2348000000402";
const hour = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "homes-primary", channel: "whatsapp", provider: "meta",
  accountId: "waba-homes", addressId: "phone-homes", tenantId, domain: "homes", environment: "test",
  eventContractVersion: "neo-homes-provider-events-v1", turnContractVersion: "neo-homes-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019700002", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
const channelAddress = { businessAccountId: route.accountId, phoneNumberId: route.addressId };
type Kind = "match alert" | "rental cost change";

async function withHomes(t: TestContext, action: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await action(await fixture(t, db));
  } finally {
    await db.close();
  }
}

async function fixture(t: TestContext, db: AppDatabase) {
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
  const during: { guard?: () => Promise<unknown>; call?: () => Promise<unknown> } = {};
  const seen = { guard: 0, stopped: 0, calls: [] as number[] };
  const interrupt = async (point: "guard" | "call") => {
    const run = during[point];
    delete during[point];
    if (run) { await run(); seen.stopped = performance.now(); }
  };
  t.mock.method(globalThis, "fetch", async () => {
    seen.calls.push(performance.now());
    await interrupt("call");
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
    homesEnabled: true, homesMatchingEnabled: true,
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
    await confirmHomesInterest(db, { ...asked, interestId: review.interestId, token: review.token, confirmationEventId: "confirm", traceId: "confirm" });
    await queueHomesRentalCostChangeNotifications(db, { ...input, listingVersion: eligible[0]!.listingVersion } as never);
  };
  /** Runs what is due through the worker's own handler and returns what it recorded. */
  const deliver = async () => {
    const command = await claimNextOutboxCommand(db, "homes-stop");
    assert.ok(command, "one Homes notice is due");
    const result = await handlers.outbox(command as never) as { providerReference: string } | undefined;
    return result?.providerReference as string;
  };
  const alert = () => db.queryOne<{ status: string; error_code: string | null }>("SELECT status, error_code FROM homes_match_alerts ORDER BY created_at DESC LIMIT 1");
  /** The app's own agreement route. */
  const agreeInApp = (sourceEventId: string) => setHomesSearchAlertConsent(db, {
    tenantId, participantId: participant.id, searchId: subscription.id, consent: true, sourceEventId });
  const timing = () => `STOP committed ${(seen.stopped - seen.guard).toFixed(1)} ms after the guard read began, ${seen.calls.length} provider call(s)`
    + (seen.calls.length ? ` at ${seen.calls.map((call) => (call - seen.guard).toFixed(1)).join(", ")} ms` : "");
  return { db, userId, during, seen, receive, queue, deliver, alert, agreeInApp, dependencies, timing };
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
