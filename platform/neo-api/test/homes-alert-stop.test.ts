import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { confirmHomesInterest, evaluateHomesListingMatches, queueHomesRentalCostChangeNotifications, stageHomesInterest } from "../src/homes/homes-matching";
import { createOrResumeHomesListingDraft } from "../src/homes/homes-listings";
import { createOrResumeHomesSearchDraft } from "../src/homes/homes-searches";
import { setHomesSearchAlertConsent } from "../src/homes/mobile-privacy-notifications/alert-consents";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { claimNextOutboxCommand, receiveInboxEvent } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { apartmentAlertsStopped, applyVerifiedNotificationIngress, getNotificationPermission, notificationRouteBinding, parseNotificationCommand, recordNotificationIngress, setNotificationPurposeConsent } from "../src/shared/notifications/preferences";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createCertifiedWhatsAppProvider, recordProviderCertification, requiredCertificationChecks } from "../src/shared/provider-certification";
import { observeWhatsAppProvider } from "../src/shared/provider-operations";
import { createRuntimeWorkerHandlers } from "../src/shared/provider-runtime";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { processHomesConversation } from "../../../whatsapp/neo-homes/src/homes-conversation";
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
const upgrade = readFileSync(new URL("../db/migrations/220_apartment_alert_stop_order.sql", import.meta.url), "utf8");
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

  /** A message as the webhook stores it. WhatsApp gives whole seconds, so `sentAt` can be before it was received. */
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
  /** In the app the agreement has only a time. In WhatsApp it also names the message that gave it. */
  const agree = (at = new Date().toISOString(), eventId = "app-consent") =>
    db.execute("UPDATE homes_search_subscriptions SET notification_consent_at = $1, notification_consent_event_id = $2", [at, eventId]);
  /** The app's own agreement route, which a phone may retry with the same ID. */
  const agreeInApp = (sourceEventId: string, now?: string) => setHomesSearchAlertConsent(db, {
    tenantId, participantId: participant.id, searchId: subscription.id, consent: true, sourceEventId, now });
  /** The real Homes conversation, naming the stored message as the worker does. */
  const say = async (body: string) => await handle(body, (await receive(body, true)).id);
  const handle = async (body: string, eventId: string) => {
    const event = { eventId, providerMessageId: eventId, fromPhoneNumber: seeker, messageType: "text" as const, body,
      channelAddress: { channel: "whatsapp" as const, provider: "mock" as const, ...channelAddress }, rawPayload: {} };
    return await processHomesConversation(db, { tenantId, conversationIdentity: "homes:seeker", routeId: route.routeId,
      sourceEventId: eventId, traceId: eventId, event, provider: mockWhatsAppProvider });
  };
  const addSearch = async () => {
    const id = randomUUID();
    await db.execute(`INSERT INTO homes_search_subscriptions SELECT (jsonb_populate_record(s, jsonb_build_object('id', $1::text, 'source_event_id', $1::text, 'conversation_identity', 'homes:seeker:2', 'area_label', 'Lekki, Lagos'))).* FROM homes_search_subscriptions s LIMIT 1`, [id]);
    return id;
  };
  /** When each search's agreement was given, its message and its version. */
  const agreements = async () => Object.fromEntries((await db.query<{ id: string; saved: string }>(
    "SELECT id, concat_ws(' ', notification_consent_at, notification_consent_event_id, version) AS saved FROM homes_search_subscriptions")).map((row) => [row.id, row.saved]));
  const timing = () => `STOP committed ${(seen.stopped - seen.guard).toFixed(1)} ms after the guard read began, ${seen.calls.length} provider call(s)`
    + (seen.calls.length ? ` at ${seen.calls.map((call) => (call - seen.guard).toFixed(1)).join(", ")} ms` : "");
  return { db, userId, during, seen, receive, queue, deliver, alert, agree, agreeInApp, say, handle, addSearch, agreements, searchId: subscription.id, dependencies, timing };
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

for (const stop of ["STOP", "stop apartment alerts", "stop promotions"]) {
  test(`after ${stop}, START alone brings no Homes alert back, and agreeing again does`, (t) => withHomes(t, async (f) => {
    await f.receive(stop, true);
    await f.receive("START NOTIFICATIONS", true);
    await f.queue("match alert");
    assert.match(await f.deliver(), /:suppressed$/);
    assert.equal(f.seen.calls.length, 0);
    await f.agree(new Date(Date.now() + 11_000).toISOString());
    await f.db.execute("UPDATE homes_match_alerts SET status = 'pending', error_code = NULL");
    await f.db.execute("UPDATE outbox_commands SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL WHERE command_type = 'domain_notification'");
    assert.match(await f.deliver(), /^wamid\./);
    assert.equal(f.seen.calls.length, 1);
  }));
}

for (const kind of ["match alert", "rental cost change"] as const) {
  for (const stop of ["STOP", "stop apartment alerts", "stop promotions"]) {
    test(`${kind}: ${stop} in the same second as the agreement still counts after START`, (t) => withHomes(t, async (f) => {
      // Agreed at .200 and stopped at .800. WhatsApp saves the stop as .000, before the agreement it followed.
      const second = Math.floor(Date.now() / 1000) * 1000 - 2000;
      await f.agree(new Date(second + 200).toISOString());
      await f.receive(stop, true, new Date(second).toISOString());
      await f.receive("START NOTIFICATIONS", true, new Date(second + 1000).toISOString());
      await f.queue(kind);
      assert.match(await f.deliver(), /:suppressed$/);
      assert.equal(f.seen.calls.length, 0);
    }));

    test(`${kind}: ${stop} received after an agreement that was handled late still counts after START`, (t) => withHomes(t, async (f) => {
      const yes = await f.receive("Yes, turn on alerts");
      await f.receive(stop, true);
      await f.receive("START NOTIFICATIONS", true);
      await f.agree(new Date().toISOString(), yes.id);
      await f.queue(kind);
      assert.match(await f.deliver(), /:suppressed$/);
      assert.equal(f.seen.calls.length, 0);
    }));

    test(`${kind}: an app agreement from before ${stop}, sent again after START, does not count as a new one`, (t) => withHomes(t, async (f) => {
      const saved = await f.agreeInApp("app-request-1", ago(60_000));
      await f.receive(stop, true, ago(30_000));
      await f.receive("START NOTIFICATIONS", true, ago(20_000));
      assert.deepEqual(await f.agreeInApp("app-request-1", new Date(Date.now() + 1000).toISOString()), saved);
      await f.queue(kind);
      assert.match(await f.deliver(), /:suppressed$/);
      assert.equal(f.seen.calls.length, 0);
    }));
  }
}

test("a new agreement in the app brings alerts back", (t) => withHomes(t, async (f) => {
  await f.agreeInApp("app-request-1", ago(60_000));
  await f.receive("STOP", true, ago(30_000));
  await f.receive("START NOTIFICATIONS", true, ago(20_000));
  await f.agreeInApp("app-request-2");
  await f.queue("match alert");
  assert.match(await f.deliver(), /^wamid\./);
}));

for (const stop of ["STOP", "stop apartment alerts", "stop promotions"]) {
  test(`after ${stop}, a saved search can turn its alerts back on in WhatsApp`, (t) => withHomes(t, async (f) => {
    await f.receive(stop, true, ago(30_000));
    if (stop === "STOP") {
      for (const body of ["hi", "notify me"]) assert.match((await f.say(body))!.message!.body!, /reply START NOTIFICATIONS, then reply “notify me”/);
      await f.receive("START NOTIFICATIONS", true, ago(3000));
    }
    const status = (await f.say("hi"))!.message!;
    assert.match(status.body!, /alerts are off because you stopped them/);
    const button = JSON.stringify(status.interactive).match(/"id":"(homes:search:alerts:[^"]+)","title":"Turn on alerts"/)![1]!;
    const on = (await f.say(stop === "STOP" ? button : "notify me"))!;
    assert.equal(on.outcome, "homes_search_alerts_on");
    assert.match(on.message!.body!, /^Alerts are on again for this search: Two-bedroom flat in Yaba, Lagos/);
    assert.doesNotMatch((await f.say("hi"))!.message!.body!, /alerts are off/);
    await f.queue("match alert");
    assert.match(await f.deliver(), /^wamid\./);
    assert.equal(f.seen.calls.length, 1);
  }));
}

for (const kind of ["match alert", "rental cost change"] as const) for (const stop of ["STOP", "stop apartment alerts", "stop promotions"]) {
  test(`${kind}: ${stop} sent after “notify me” but received before it still counts`, (t) => withHomes(t, async (f) => {
    await f.receive(stop, true, ago(20_000));
    const yes = await f.receive("notify me", true, ago(25_000));
    await f.agree(new Date().toISOString(), yes.id);
    await f.receive("START NOTIFICATIONS", true, ago(10_000));
    await f.queue(kind);
    assert.match(await f.deliver(), /:suppressed$/);
    assert.equal(f.seen.calls.length, 0);
  }));

  test(`${kind}: ${stop} still counts when our clock was ahead of WhatsApp's at an app agreement`, (t) => withHomes(t, async (f) => {
    await f.agree(ago(20_000));
    await f.receive(stop, true, ago(25_000));
    await f.receive("START NOTIFICATIONS", true, ago(10_000));
    await f.queue(kind);
    assert.match(await f.deliver(), /:suppressed$/);
    assert.equal(f.seen.calls.length, 0);
  }));
}

test("with two stopped searches, Neo asks which, and each button turns on only its own search once", (t) => withHomes(t, async (f) => {
  const other = await f.addSearch();
  await f.receive("stop apartment alerts", true, ago(30_000));
  const before = await f.agreements();
  const asked = (await f.say("notify me"))!;
  assert.equal(asked.outcome, "homes_search_alerts_choice");
  assert.deepEqual(await f.agreements(), before, "a typed reply that fits two searches changes nothing");
  const ids = [...JSON.stringify(asked.message!.interactive).matchAll(/"id":"(homes:search:alerts:[^"]+)"/g)].map((match) => match[1]!);
  assert.equal(ids.length, 2);
  const own = ids.find((id) => id.includes(f.searchId))!;
  assert.equal((await f.say(own))!.outcome, "homes_search_alerts_on");
  const changed = await f.agreements();
  assert.notEqual(changed[f.searchId], before[f.searchId]);
  assert.equal(changed[other], before[other]);
  // The same button again, and another search's ID with a wrong version or a past expiry, do nothing.
  const [, , , , version, expiry] = ids.find((id) => id.includes(other))!.split(":");
  for (const stale of [own, `homes:search:alerts:${other}:${Number(version) + 1}:${expiry}`, `homes:search:alerts:${other}:${version}:1`, `homes:search:alerts:${randomUUID()}:1:${expiry}`]) {
    assert.equal((await f.say(stale))!.outcome, "homes_search_alerts_stale");
  }
  assert.deepEqual(await f.agreements(), changed);
}));

test("handling the same “notify me” twice answers again and changes nothing else", (t) => withHomes(t, async (f) => {
  await f.receive("stop apartment alerts", true, ago(30_000));
  const stored = await f.receive("notify me", true);
  assert.equal((await f.handle("notify me", stored.id))!.outcome, "homes_search_alerts_on");
  const saved = await f.agreements();
  assert.equal((await f.handle("notify me", stored.id))!.outcome, "homes_search_alerts_on");
  assert.deepEqual(await f.agreements(), saved);
  await f.receive("stop apartment alerts", true, new Date(Date.now() + 1000).toISOString());
  assert.equal((await f.handle("notify me", stored.id))!.outcome, "homes_search_alerts_stopped");
}));

for (const [name, change] of [["a Commerce property watch", "commerce_watch_step = 'watching'"], ["an expired search", "expires_at = '2026-01-01T00:00:00.000Z'"]] as const) {
  test(`Homes does not offer or claim to turn on ${name}`, (t) => withHomes(t, async (f) => {
    await f.receive("stop apartment alerts", true, ago(30_000));
    await f.db.execute(`UPDATE homes_search_subscriptions SET ${change}`);
    const before = await f.agreements();
    for (const body of ["hi", "notify me"]) assert.doesNotMatch((await f.say(body))?.message?.body ?? "", /[Aa]lerts are (?:on|off)/);
    assert.deepEqual(await f.agreements(), before);
  }));
}

for (const [name, change, reply] of [
  ["paused", "UPDATE homes_search_subscriptions SET status = 'paused'", /The search is paused/],
  ["off in the app", "INSERT INTO homes_mobile_notification_preferences (tenant_id, participant_id, kind, enabled, updated_at) SELECT tenant_id, participant_id, 'match_alert', FALSE, updated_at FROM homes_search_subscriptions LIMIT 1", /off in your Homes app settings/],
] as const) {
  test(`when alerts are ${name}, turning them back on does not say they are on`, (t) => withHomes(t, async (f) => {
    await f.receive("stop apartment alerts", true, ago(30_000));
    await f.db.execute(change);
    const answer = (await f.say("notify me"))!;
    assert.equal(answer.outcome, "homes_search_alerts_on");
    assert.match(answer.message!.body!, reply);
    assert.doesNotMatch(answer.message!.body!, /Alerts are on/);
  }));
}

test("with Homes matching off, a queued notice is not sent", (t) => withHomes(t, async (f) => {
  await f.queue("match alert");
  f.dependencies.homesMatchingEnabled = false;
  assert.equal(await f.deliver(), undefined);
  assert.equal(f.seen.calls.length, 0);
}));

test("a stop leaves a person who never had a Commerce apartment permission able to be offered one", (t) => withHomes(t, async (f) => {
  await f.receive("STOP", true, ago(5000));
  await f.receive("START NOTIFICATIONS", true, ago(3000));
  await f.db.execute(upgrade);
  // Commerce offers “Allow alerts” only while no permission is saved. A saved refusal is never offered again.
  assert.equal(await getNotificationPermission(f.db, f.userId, "purpose", "apartment_match_alerts"), undefined);
}));

test("an agreement in a message received after the stop brings alerts back", (t) => withHomes(t, async (f) => {
  await f.receive("STOP", true, ago(5000));
  await f.receive("START NOTIFICATIONS", true, ago(3000));
  const yes = await f.receive("Yes, turn on alerts");
  await f.agree(ago(hour), yes.id);
  await f.queue("match alert");
  assert.match(await f.deliver(), /^wamid\./);
  assert.equal(f.seen.calls.length, 1);
}));

for (const stop of ["STOP", "stop promotions"]) for (const kind of ["match alert", "rental cost change"] as const) {
  test(`${kind}: ${stop} applied before the upgrade counts, until the person agrees again`, (t) => withHomes(t, async (f) => {
    await f.receive(stop, true);
    await f.receive("START NOTIFICATIONS", true);
    // The version before this one saved no order for stopping promotions.
    await f.db.execute("UPDATE neo_notification_permissions SET stopped_receipt_order = NULL WHERE scope_key = 'apartment_match_alerts'");
    await f.db.execute(upgrade);
    await f.queue(kind);
    assert.match(await f.deliver(), /:suppressed$/);
    assert.equal(f.seen.calls.length, 0);
    assert.equal(await apartmentAlertsStopped(f.db, seeker, { at: new Date(Date.now() + 11_000).toISOString(), eventId: "app-consent" }), false);
  }));
}

test("the upgrade leaves a person who never stopped alone", (t) => withHomes(t, async (f) => {
  await f.receive("Hello", true);
  await setNotificationPurposeConsent(f.db, f.userId, "apartment_match_alerts", true);
  await f.db.execute(upgrade);
  await f.queue("match alert");
  assert.match(await f.deliver(), /^wamid\./);
}));

test("agreeing to alerts while STOP is still on does not send one", (t) => withHomes(t, async (f) => {
  await f.receive("STOP", true);
  await f.agree();
  await f.queue("match alert");
  assert.match(await f.deliver(), /:suppressed$/);
  assert.equal(f.seen.calls.length, 0);
}));
