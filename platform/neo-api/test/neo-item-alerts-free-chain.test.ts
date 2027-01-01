import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import { handleSavedRequestTurn, type SavedRequestReply } from "../../../whatsapp/neo-commerce/src/saved-requests";
import { createUser } from "../src/commerce/commerce";
import { itemMatchRelevance, itemMatchingQueue } from "../src/commerce/item-matching";
import { composeItemAlerts } from "../src/entry/item-alerts";
import { composeReminderDelivery } from "../src/entry/reminder-delivery";
import { readEnv } from "../src/shared/env";
import { isApprovedPublication } from "../src/commerce/publication-approval";
import { confirmPersonalItem, personalItemSubmissionDigest, reviewPersonalItem, savePersonalItemDraft,
  type PersonalItemFacts } from "../src/commerce/personal-items";
import { enqueueMatch } from "../src/neo-core/item-match-jobs";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { dispatchNotification, recordNotificationQueueFailure, type NotificationRuntime } from "../src/shared/notifications/dispatch";
import { getNotificationPermission, notificationRouteBinding, setNotificationPurposeConsent } from "../src/shared/notifications/preferences";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createDomainQueueDirectory, dispatchDomainOutbox } from "../src/shared/platform/domain-queue";
import { confirmationWebHandoffStore } from "../src/shared/platform/web-handoff-store";
import { issueScopedWebHandoff } from "../src/shared/presentation/web-handoff";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { approvePersonalItem } from "./personal-approval-fixture";

/** #633: “track the price” through to a free in-window alert for a Neo listing, on the existing matching and alert services. */

const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-test", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
const db = openDatabase(testPostgresDatabaseUrl(), { schema: "neo_test_" + randomUUID().replaceAll("-", ""), dropSchemaOnClose: true });
const seller = canonicalEntryFromVerifiedRoute({ tenantId: "neo", domain: "commerce", routeId: "shop" }, "+2348095963301")!;
const messages: WhatsAppOutboundMessage[] = [];
const provider = { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) {
  messages.push(message);
  return { providerMessageId: randomUUID(), rawPayload: {} };
} };
const link = async (_tx: unknown, reference: string, version: number) => `https://example.invalid/i/${reference}/v/${version}`;
const queue = itemMatchingQueue(isApprovedPublication,
  { environment: "test", routes: new Map([[route.routeId, route]]), publicItemLink: link });
// Late morning tomorrow, so quiet hours never decide the outcome.
const now = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10) + "T11:00:00.000Z";
let free = true;
let asked_free = 0;
let revokeAfter = Infinity;
let soldDuring: { call: number; sell: () => Promise<unknown> } | undefined;
const env = readEnv({ APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: "true", DATABASE_URL: testPostgresDatabaseUrl() });
// The composition a server uses, restricted to free in-window delivery: no template and no money.
const composed = composeItemAlerts(db, env, { origin: "https://shop.example.test", tenantId: "neo", deployed: true },
  new Map([[route.routeId, route]]), new Map([[route.routeId, provider]]), new Map(), {
    routeId: route.routeId, allowsCost: async () => assert.fail("paid approval read"), free: async () => {
      if (free && asked_free + 1 === soldDuring?.call) await soldDuring.sell();
      return free && ++asked_free <= revokeAfter;
    },
  })!;
// Composed with reminder delivery, as a server with both does.
const both = composeReminderDelivery(db, env, new Map([[route.routeId, route]]), new Map([[route.routeId, provider]]), new Map(),
  { routeId: route.routeId }, composed)!;
// Lets a test change a listing after the alert is decided and before the last check.
let beforeTransport: (() => Promise<unknown>) | undefined;
const runtime: NotificationRuntime = { ...both.runtime, clock: () => now,
  sendStillFree: async (...args) => {
    await beforeTransport?.();
    beforeTransport = undefined;
    return both.runtime.sendStillFree!(...args);
  },
  stillRelevant: itemMatchRelevance(isApprovedPublication, link) };
let owner: string;

before(async () => {
  await runMigrations(db);
  owner = (await resolveCanonicalParticipant(db, seller))!.userId;
});
after(() => db.close());

const SEARCH = "Find me black sneakers under ₦20,000.";
const offer = { id: randomUUID(), query: SEARCH, words: SEARCH };

async function buyer(phone: string) {
  const id = (await createUser(db, { phoneNumber: phone, roles: ["buyer"] })).id;
  await db.execute("INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1,$2,$3,$4)",
    [id, route.routeId, notificationRouteBinding(route), new Date(Date.parse(now) - 600_000).toISOString()]);
  const say = async (body: string, extra: Record<string, unknown> = {}) => {
    const reply = await db.transaction(tx => handleSavedRequestTurn(tx, { participantId: id, tenantId: "neo", routeBinding: "route",
      inboundEventId: randomUUID(), body, alertsAvailable: true, ...extra }));
    assert.ok(reply, "not handled: " + body);
    return reply;
  };
  const tap = (reply: SavedRequestReply, title: string, extra: Record<string, unknown> = {}) => {
    const control = reply.controls.find(item => item.title === title);
    assert.ok(control, `no “${title}” in ${JSON.stringify(reply)}`);
    return say(control.id, { ...extra, controlId: control.id });
  };
  const shown = await say("Track the price for me.", { offer, previousBody: SEARCH });
  const draft = await tap(shown, "Save request", { offer });
  const saved = await tap(await say("used, anywhere", { prompt: draft.prompt }), "Confirm");
  return { id, say, tap, saved };
}

async function publish(priceKobo: number, draft?: { reference: string; version: number }) {
  const facts: PersonalItemFacts = { name: "black sneakers", condition: "used", area: "Tanke", priceKobo, acceptsOffers: true,
    quantity: 1, fulfilment: "pickup", durationDays: 7, faults: [] };
  const action = draft ? "price" : "publish";
  const item = draft ?? await savePersonalItemDraft(db, seller, { name: "Private chat" });
  await approvePersonalItem(db, item.reference, facts);
  const receipt = await issueScopedWebHandoff({
    store: confirmationWebHandoffStore(db, seller.tenantId),
    claims: { route: "web.personal_item", purpose: "commerce.personal_item." + action, actorId: owner,
      subjectId: item.reference, subjectVersion: String(item.version), goalId: personalItemSubmissionDigest(facts),
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() },
  });
  const { review } = await reviewPersonalItem(db, seller, item.reference, action, { receipt, facts });
  return confirmPersonalItem(db, seller, item.reference, review.token);
}

/** Runs queued work; without `send`, stops at the first notification still waiting to go out. */
async function work(send = false) {
  const directory = createDomainQueueDirectory(queue);
  for (let i = 0; i < 20; i++) {
    if (!send && !await db.queryOne("SELECT 1 FROM outbox_commands WHERE command_type LIKE 'match\\_%' AND status='pending'")) return;
    const { outbox } = await runDurableWorkerOnce(db, {
      notificationsEnabled: true, inbox: () => assert.fail("unexpected inbox"),
      outbox: async command => {
        if (command.commandType.startsWith("match_")) await dispatchDomainOutbox(db, directory, command);
        else await dispatchNotification(db, command, runtime);
      },
      afterOutboxFailure: command => recordNotificationQueueFailure(db, command, now),
    }, { workerId: randomUUID(), now, clock: () => now });
    if (!outbox) return;
    assert.equal(outbox.status, "completed", outbox.errorMessage ?? outbox.status);
  }
  assert.fail("work did not settle");
}
const intents = (participantId: string) => db.query<{ suppressed_reason: string | null }>(
  "SELECT suppressed_reason FROM neo_notification_intents WHERE participant_id=$1 ORDER BY ordinal", [participantId]);

test("track, save, consent, then alert only for a price inside budget, once, and never for a sold item", async () => {
  const asked = await buyer("+2348095963302");
  const silent = await buyer("+2348095963303");
  assert.match(asked.saved.replyText, /off until you turn them on/);
  assert.equal(await getNotificationPermission(db, asked.id, "purpose", "item_match_alerts"), undefined);
  const disclosure = await asked.tap(asked.saved, "Tell me at once");
  assert.equal((await asked.tap(disclosure, "Turn on alerts")).replyText.includes("Alerts: each match"), true);
  await work(true);

  // Above the budget, then exactly on it: “under ₦20,000” covers neither.
  let item = await publish(2_500_000);
  await work();
  item = await publish(2_000_000, item);
  await work();
  assert.deepEqual(await intents(asked.id), []);

  item = await publish(1_900_000, item);
  await work();
  assert.equal((await intents(asked.id)).length, 1);
  await work(true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.toPhoneNumber, "+2348095963302");
  assert.equal(messages[0]!.messageType, "text");
  assert.equal(messages[0]!.template, undefined);
  assert.ok(messages[0]!.body?.includes("https://example.invalid/i/"), messages[0]!.body ?? "");

  // The same version matched again, and a higher price, tell the buyer nothing new.
  // A new cursor makes a new job; the publication's own cursor would be dropped as a repeat.
  const jobs = async () => (await db.queryOne<{ count: number }>(
    "SELECT count(*)::int AS count FROM outbox_commands WHERE command_type='match_item'"))!.count;
  const before = await jobs();
  await enqueueMatch(db, { reference: item.reference, version: item.version, after: "!" });
  assert.equal(await jobs(), before + 1);
  await work(true);
  item = await publish(1_950_000, item);
  await work(true);
  assert.equal(messages.length, 1);
  assert.equal((await intents(asked.id)).length, 1);

  // A further drop is queued, then the item sells before it is sent.
  item = await publish(1_500_000, item);
  await work();
  assert.equal((await intents(asked.id)).length, 2);
  const { review } = await reviewPersonalItem(db, seller, item.reference, "sold");
  await confirmPersonalItem(db, seller, item.reference, review.token);
  await work(true);
  assert.equal(messages.length, 1, "no alert for a sold item");
  assert.notEqual((await intents(asked.id))[1]!.suppressed_reason, null);

  // Saving alone never consented to anything.
  assert.deepEqual(await intents(silent.id), []);

  // Consent withdrawn while an alert waits: it is not sent.
  const next = await publish(1_800_000);
  await work();
  assert.equal((await intents(asked.id)).length, 3);
  await setNotificationPurposeConsent(db, asked.id, "item_match_alerts", false);
  await work(true);
  assert.equal(messages.length, 1);
  assert.ok(next.reference);

  // Withdrawal turned that buyer's alerts off, so the free-only refusals use a buyer whose alerts are on.
  const phone = "+2348095963304";
  const third = await buyer(phone);
  await third.tap(await third.tap(third.saved, "Tell me at once"), "Turn on alerts");
  await work(true);
  const sent = () => messages.filter(message => message.toPhoneNumber === phone).length;
  /** A new matching listing: proves an alert was created, and says why it was or was not sent. */
  const listed = async (priceKobo: number) => {
    const alerts = (await intents(third.id)).length;
    await publish(priceKobo);
    await work(true);
    assert.equal((await intents(third.id)).length, alerts + 1, "an alert was created");
    return (await db.queryOne<{ state: string; reason_code: string | null }>(
      "SELECT state, reason_code FROM neo_notification_deliveries WHERE participant_id=$1 ORDER BY created_at DESC, id LIMIT 1",
      [third.id]))!;
  };
  assert.equal((await listed(1_700_000)).state, "accepted");
  assert.equal(sent(), 1);

  // Free when decided but not just before transport: the dispatcher's second check stops it.
  revokeAfter = asked_free + 1;
  assert.deepEqual(await listed(1_650_000), { state: "held", reason_code: "budget_unavailable" });
  assert.equal(asked_free, revokeAfter + 1, "asked twice: yes at the decision, no before transport");
  revokeAfter = Infinity;

  free = false;
  assert.deepEqual(await listed(1_640_000), { state: "held", reason_code: "budget_unavailable" });
  free = true;

  // Sold or withdrawn after the decision: the listing is read again before transport.
  for (const [priceKobo, action] of [[1_630_000, "sold"], [1_620_000, "withdraw"]] as const) {
    let stopped = false;
    let listing: { reference: string } | undefined;
    beforeTransport = async () => {
      const { review } = await reviewPersonalItem(db, seller, listing!.reference, action);
      await confirmPersonalItem(db, seller, listing!.reference, review.token);
      stopped = true;
    };
    const alerts = (await intents(third.id)).length;
    listing = await publish(priceKobo);
    await work(true);
    assert.equal(stopped, true, action + " happened between the decision and transport");
    assert.equal((await intents(third.id)).length, alerts + 1);
    assert.equal(sent(), 1, "no alert for a listing that is " + action);
  }

  // Sold while the last free check was still answering: the listing is read after it.
  {
    let listing: { reference: string } | undefined;
    let stopped = false;
    soldDuring = { call: asked_free + 2, sell: async () => {
      const { review } = await reviewPersonalItem(db, seller, listing!.reference, "sold");
      await confirmPersonalItem(db, seller, listing!.reference, review.token);
      stopped = true;
    } };
    listing = await publish(1_615_000);
    await work(true);
    soldDuring = undefined;
    assert.equal(stopped, true, "sold during the check before transport");
    assert.equal(sent(), 1, "no alert for a listing sold during that check");
  }

  // Rate records can only refuse. A USD price with no exchange rate, or a positive naira price, is not free.
  const listing = await publish(1_610_000);
  await work();
  const current = [(await db.queryOne<{ intent: never }>(
    "SELECT intent FROM neo_notification_intents WHERE participant_id=$1 ORDER BY ordinal DESC LIMIT 1", [third.id]))!.intent];
  assert.ok(listing.reference);
  const check = () => composed.runtime.sendStillFree!(db, current, now);
  const rate = async (currency: "NGN" | "USD", minor: string) => {
    await db.execute("ALTER TABLE neo_cost_rates DISABLE TRIGGER USER");
    await db.execute("DELETE FROM neo_cost_rates");
    await db.execute(`INSERT INTO neo_cost_rates (id, provider, product, model, operation, market, category, unit, currency,
        effective_at, tiers, monthly_free_units, source_url, verified_on, confidence, expires_at)
      VALUES ($1,'meta','whatsapp','','send','NG','service','message',$2,$3,$4::jsonb,0,
        'https://pricing.example.test/rates',$5,'verified',$6)`,
    [randomUUID(), currency, new Date(Date.now() - 3_600_000).toISOString(),
      JSON.stringify([{ from: "0", minorPerUnit: minor }]), new Date().toISOString().slice(0, 10), new Date(Date.parse(now) + 86_400_000).toISOString()]);
  };
  assert.equal(await check(), true, "no rate record: the free check decides");
  await rate("NGN", "0");
  assert.equal(await check(), true);
  const askedBefore = asked_free;
  for (const [currency, minor] of [["NGN", "700"], ["USD", "1"], ["USD", "0.0067"]] as const) {
    await rate(currency, minor);
    assert.equal(await check(), false, currency + " " + minor);
    assert.equal(await composed.available(route, phone), false);
  }
  assert.equal(asked_free, askedBefore, "a yes from the free check could not have counted");
  await db.execute("DELETE FROM neo_cost_rates");

  // Only the Nigerian market is supported, whatever the free check says.
  assert.equal(await composed.available(route, "+12025550123"), false);
  assert.equal(await composed.available(route, phone), true);
  const abroad = await buyer("+12025550123");
  assert.equal(await composed.runtime.sendStillFree!(db, [{ ...current[0]! as object, participantId: abroad.id }] as never, now), false);

  await db.execute("UPDATE neo_notification_windows SET last_inbound_at=$2 WHERE participant_id=$1",
    [third.id, new Date(Date.parse(now) - 86_400_000).toISOString()]);
  assert.deepEqual(await listed(1_600_000), { state: "held", reason_code: "template_unavailable" });
  assert.equal(sent(), 1);
});

test("a free check does not replace provider certification on staging", async () => {
  const meta = { ...mockWhatsAppProvider, name: "meta" as const, sendMessage: () => assert.fail("must not send") };
  const operational = { ...route, environment: "staging" as const };
  const target = { provider: "meta", capability: "whatsapp", environment: "staging-test", adapterVersion: "v1",
    credentialVersion: route.operationalProfile.credentialVersion, callbackUrl: "https://shop.example.test/webhooks/whatsapp" };
  const staging = { APP_ENV: "staging", PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test", STAGING_SAVED_REQUESTS_ENABLED: true,
    STAGING_PERSONAL_ITEMS_ENABLED: true, MOCK_WHATSAPP_PROVIDER: false, META_WHATSAPP_PHONE_NUMBER_ID: route.addressId,
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: route.accountId };
  const uncertified = composeItemAlerts(db, staging as never,
    { origin: "https://shop.example.test", tenantId: "neo", deployed: true },
    new Map([[route.routeId, operational]]), new Map([[route.routeId, meta]]), new Map([[route.routeId, target as never]]),
    { routeId: route.routeId, allowsCost: async () => assert.fail("paid approval read"),
      free: async () => assert.fail("asked without certification") });
  assert.ok(uncertified, "the composition itself is valid");
  assert.equal(await uncertified.available(operational, "+2348095963302"), false);
  const who = (await db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number=$1", ["+2348095963302"]))!.id;
  assert.equal(await uncertified.runtime.sendStillFree!(db, [{ eventType: "item_match", participantId: who } as never], now), false);
});
