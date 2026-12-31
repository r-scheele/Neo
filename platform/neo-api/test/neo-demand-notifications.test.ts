import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { itemMatchRelevance, itemMatchingQueue } from "../src/commerce/item-matching";
import { approveDemandAlert, openDemandAlertReview } from "../src/neo-core/demand-alerts";
import {
  approveDemandReview, changeDemandRequest, createDemandRequest, getDemandRequest, type DemandAlertChoice, type DemandRequest,
} from "../src/neo-core/demand-requests";
import { enqueueMatch } from "../src/neo-core/item-match-jobs";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import {
  AmbiguousProviderError, claimNextOutboxCommand, completeOutboxCommand, failOutboxCommand, ProviderResponseError, receiveInboxEvent,
  replayOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce,
} from "../src/shared/durable-queue";
import { dispatchNotification, recordNotificationQueueFailure, type NotificationRuntime } from "../src/shared/notifications/dispatch";
import {
  applyNotificationCommand, getNotificationPermission, getNotificationPreferences, notificationRouteBinding, parseNotificationCommand,
  recordNotificationIngress, recordProviderMarketingOptOut, setNotificationPurposeConsent,
} from "../src/shared/notifications/preferences";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../src/shared/notifications/templates";
import { createNotificationWhatsAppAdapter } from "../src/shared/notifications/whatsapp";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createDomainQueueDirectory, dispatchDomainOutbox } from "../src/shared/platform/domain-queue";
import { deliverWhatsAppOutboxCommand, reconcileProviderCommandSucceeded } from "../src/shared/provider-runtime";
import { queueDueRetentionAlert, scheduleRetentionAlert } from "../src/shared/retention-notifications";
import { listBuyerSavedIntents, saveBuyerIntent, setBuyerNotificationConsent } from "../src/shared/saved-intents";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { alertRoute, receipt, type ReceiptChange } from "./neo-demand-receipt-fixture";
import { approvePersonalItem } from "./personal-approval-fixture";

const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-test", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
const schema = "neo_test_" + randomUUID().replaceAll("-", "");
const connect = (dropSchemaOnClose = false) => openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose });
const db = connect(true);
const purpose = "item_match_alerts";
const phone = "+2348095920002";
const binding = "review-route";
const here = { available: true };
const messages: WhatsAppOutboundMessage[] = [];
const adapter = createNotificationWhatsAppAdapter({ ...mockWhatsAppProvider, sendMessage(message) {
  messages.push(message);
  return { providerMessageId: randomUUID(), rawPayload: {} };
} });
const approved = async () => true;
const publicItemLink = async (_tx: AppDatabase, ref: string, v: number) => `https://example.invalid/i/${ref}/v/${v}`;
const routes = new Map([[route.routeId, route]]);
let buyer: string, owner: string, now: string, runtime: NotificationRuntime;
const clock = () => now;
const later = (minutes: number) => new Date(Date.parse(now) + minutes * 60000).toISOString();

before(async () => {
  await runMigrations(db);
  owner = (await createUser(db, { phoneNumber: "+2348095920001", roles: ["buyer"] })).id;
  buyer = (await createUser(db, { phoneNumber: phone, roles: ["buyer"] })).id;
  await proposeNotificationTemplate(db, route, { name: "fixture_match", language: "en", version: 1, purpose, category: "marketing",
    eventTypes: ["item_match"], variables: [{ field: "count", maxLength: 3, sensitivity: "public" }], quickReplies: [] });
});
after(async () => { await db.close(); });
beforeEach(async () => {
  messages.length = 0;
  now = new Date(Date.now() + 86400000).toISOString().slice(0, 10) + "T11:00:00.000Z";
  runtime = { enabled: true, environment: "test", routes, adapters: new Map([[route.routeId, adapter]]), clock,
    hasBudget: async () => true, stillRelevant: itemMatchRelevance(approved, publicItemLink) };
  for (const table of ["neo_notification_ingress", "neo_notification_intents", "neo_notification_deliveries", "outbox_commands",
    "buyer_saved_intents", "buyer_notification_consents", "neo_demand_requests", "neo_personal_items",
    "neo_notification_preferences", "neo_notification_permissions", "neo_notification_windows"]) {
    await db.execute(`DELETE FROM ${table}`);
  }
  await db.execute("INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1,$2,$3,$4)",
    [buyer, route.routeId, notificationRouteBinding(route), later(-10)]);
  await db.execute("UPDATE neo_notification_templates SET last_verified_at=NULL");
  await saveNotificationTemplateSnapshot(db, route, [{ name: "fixture_match", language: "en", version: 1,
    status: "approved", category: "marketing", bodyVariableCount: 1, quickReplyIndices: [] }], later(-60));
});

const consent = () => setNotificationPurposeConsent(db, buyer, purpose, true);
const command = (text: string) => applyNotificationCommand(db, buyer, parseNotificationCommand(text)!, new Date().toISOString());

async function request(product = "iPhone 13"): Promise<DemandRequest> {
  const { request } = await createDemandRequest(db, buyer, { sourceKey: randomUUID(), requirements: {
    product, condition: "any", location: { area: "Tanke", flexibility: "anywhere" }, priceCeiling: null,
  } });
  return changeDemandRequest(db, buyer, request.id, "confirm", request.version);
}
const open = (target: DemandRequest, extra: Partial<DemandAlertChoice> & { available?: boolean } = {}) =>
  openDemandAlertReview(db, buyer, { tenantId: "neo", routeBinding: binding, requestId: target.id,
    expectedVersion: target.version, frequency: "each_match", available: true, ...extra });
async function held(target: DemandRequest, extra: Partial<DemandAlertChoice> = {}) {
  const result = await open(target, extra);
  assert.equal(result.status, "review", JSON.stringify(result));
  return (result as Extract<typeof result, { status: "review" }>).review.id;
}
async function turnOn(target: DemandRequest, extra: Partial<DemandAlertChoice> = {}) {
  const result = await approveDemandAlert(db, buyer, await held(target, extra), binding, here);
  assert.equal(result.status, "on", JSON.stringify(result));
  return (result as Extract<typeof result, { status: "on" }>).request;
}
const notify = async (id: string) => (await getDemandRequest(db, buyer, id)).requirements.notify;

async function tick(dispatch = false) {
  const directory = createDomainQueueDirectory(itemMatchingQueue(approved, { environment: "test", routes, publicItemLink }));
  return (await runDurableWorkerOnce(db, {
    notificationsEnabled: dispatch, inbox: () => assert.fail("unexpected inbox"),
    outbox: async job => {
      if (dispatch) await dispatchNotification(db, job, runtime);
      else await dispatchDomainOutbox(db, directory, job);
    },
    afterOutboxFailure: (job) => recordNotificationQueueFailure(db, job, now),
  }, { workerId: randomUUID(), now, clock })).outbox;
}
async function matchAll() {
  for (let job = await tick(); job; job = await tick()) assert.equal(job.status, "completed", job.errorMessage ?? "unexpected job status");
}
async function item(name = "iPhone 13") {
  const reference = randomUUID();
  const facts = { name, condition: "used", area: "Tanke", quantity: 1, fulfilment: "pickup", faults: [], priceKobo: 500000 };
  await db.execute(`INSERT INTO neo_personal_items(reference, participant_id, version, state, facts, web_facts, expires_at)
    VALUES ($1,$2,1,'published','{}',$3,$4)`, [reference, owner, JSON.stringify(facts), later(7200)]);
  await approvePersonalItem(db, reference, facts, "neo", 1);
  await enqueueMatch(db, { reference, version: 1, after: "" });
  return reference;
}
const intents = () => db.query<{ mode: string; suppressed_reason: string | null }>(
  "SELECT intent->'delivery'->>'mode' AS mode, suppressed_reason FROM neo_notification_intents ORDER BY ordinal");

async function legacy(query = "iPhone 13", consented = true) {
  const intent = await saveBuyerIntent(db, { buyerId: buyer, intentType: "search", query });
  if (consented) {
    await setBuyerNotificationConsent(db, { buyerId: buyer, purpose: "saved_search_match", granted: true,
      templateName: "fixture_search", templateVersion: "1" });
  }
  return intent;
}
const activation = { alertsEnabled: true, privacyFulfilmentComplete: true, templateApproved: true, exactTargetCertified: true };
/** A delivery already holding its whatsapp_send command, as the legacy path leaves it. */
async function queuedLegacy(savedIntentId: string) {
  const granted = await db.queryOne<{ id: string }>("SELECT id FROM buyer_notification_consents WHERE buyer_id=$1 AND purpose='saved_search_match'", [buyer]);
  const id = randomUUID();
  await db.execute(`INSERT INTO buyer_notification_deliveries (id, buyer_id, saved_intent_id, consent_id, trigger_type,
      trigger_reference, idempotency_key, channel, template_name, template_version, status, scheduled_for, outcome_json, created_at, updated_at)
    VALUES ($1,$2,$3,$4,'seller_added_item',$1,$1,'whatsapp','fixture_search','1','scheduled',$5,'{}',$5,$5)`,
  [id, buyer, savedIntentId, granted!.id, new Date().toISOString()]);
  await queueDueRetentionAlert(db, { deliveryId: id, provider: "meta", route: alertRoute, activation });
  return id;
}
const claim = async () => (await claimNextOutboxCommand(db, "legacy", { now: new Date(Date.now() + 1000).toISOString() }))!;

test("an alert needs a working link, its own consent and no opt-out, and saving grants none of them", async () => {
  const target = await request();
  assert.deepEqual(await open(target, { available: false }), { status: "unavailable" });
  assert.deepEqual(await open(target), { status: "consent_required" });
  assert.equal(await getNotificationPermission(db, buyer, "purpose", purpose), undefined);
  await consent();
  await recordProviderMarketingOptOut(db, buyer);
  await db.execute("UPDATE neo_notification_permissions SET granted=TRUE WHERE participant_id=$1", [buyer]);
  assert.deepEqual(await open(target), { status: "opted_out" });
  assert.equal((await getNotificationPreferences(db, buyer)).marketingOptedOut, true);
  await db.execute("DELETE FROM neo_notification_preferences");

  const review = await held(target);
  assert.equal(await notify(target.id), "none");
  assert.deepEqual(await approveDemandAlert(db, buyer, review, binding, { available: false }), { status: "unavailable" });
  await assert.rejects(approveDemandReview(db, buyer, review, binding), /needs its own approval/);
  await assert.rejects(approveDemandAlert(db, owner, review, binding, here));
  await assert.rejects(approveDemandAlert(db, buyer, review, "another-route", here), /no longer open/);
  const on = await approveDemandAlert(db, buyer, review, binding, here);
  assert.equal(on.status, "on");
  assert.equal(await notify(target.id), "each_match");
  await assert.rejects(approveDemandAlert(db, buyer, review, binding, here), /no longer open/);
  await assert.rejects(open(target), /changed/);
});

for (const [name, withdraw] of [
  ["STOP", () => command("stop")],
  ["stop promotions", () => command("stop promotions")],
  ["stop item alerts", () => command("stop item alerts")],
  ["revoked consent", () => setNotificationPurposeConsent(db, buyer, purpose, false)],
  ["a provider opt-out", () => recordProviderMarketingOptOut(db, buyer)],
] as const) {
  test(`${name} silences requests and drops a waiting choice, and consenting again restores neither`, async () => {
    await consent();
    const on = await turnOn(await request());
    const waiting = await request("Samsung A14");
    const review = await held(waiting);
    await withdraw();
    assert.equal(await notify(on.id), "none");
    await db.execute("DELETE FROM neo_notification_preferences");
    await consent();
    assert.equal(await notify(on.id), "none");
    const restarted = connect();
    try {
      await assert.rejects(approveDemandAlert(restarted, buyer, review, binding, here), /no longer open/);
    } finally {
      await restarted.close();
    }
    assert.equal(await notify(waiting.id), "none");
  });
}

test("a STOP still waiting in the inbox is applied before an approval", async () => {
  await consent();
  const target = await request();
  const review = await held(target);
  await db.transaction(async tx => {
    const { event } = await receiveInboxEvent(tx, { provider: "meta", eventType: "whatsapp_message", providerEventId: randomUUID(),
      conversationKey: phone, payload: {}, now, completed: { outcome: "processed", result: {} } });
    await recordNotificationIngress(tx, event, { phone, routeId: route.routeId, routeBinding: notificationRouteBinding(route),
      occurredAt: now, command: { kind: "stop_all" } });
  });
  await assert.rejects(approveDemandAlert(db, buyer, review, binding, here), /no longer open/);
  assert.equal(await notify(target.id), "none");
});

test("pausing and resuming leaves the request silent until a new choice", async () => {
  await consent();
  const on = await turnOn(await request());
  const paused = await changeDemandRequest(db, buyer, on.id, "pause", on.version);
  const resumed = await changeDemandRequest(db, buyer, on.id, "resume", paused.version);
  assert.equal(await notify(on.id), "none");
  await item();
  await matchAll();
  assert.equal((await intents()).length, 0);
  assert.equal((await turnOn(resumed, { frequency: "daily_digest" })).requirements.notify, "daily_digest");
});

test("matches already there are grouped, later ones arrive as chosen, and a rerun adds nothing", async () => {
  await consent();
  const target = await request();
  await item();
  await item();
  await matchAll();
  assert.equal((await intents()).length, 0);
  await turnOn(target);
  await matchAll();
  assert.deepEqual((await intents()).map(row => row.mode), ["daily_digest", "daily_digest"]);
  await item();
  await matchAll();
  assert.deepEqual((await intents()).map(row => row.mode), ["daily_digest", "daily_digest", "immediate"]);
  await db.execute("UPDATE outbox_commands SET status='pending' WHERE command_type LIKE 'match_%'");
  await matchAll();
  assert.equal((await intents()).length, 3);
});

test("an older search for the same words is replaced only when named", async () => {
  await consent();
  const old = await legacy();
  // A saved cart is not a search, so it neither blocks the switch nor is touched by it.
  const now = new Date().toISOString();
  await db.execute(`INSERT INTO buyer_saved_intents (id, buyer_id, intent_type, label, constraints_json, snapshot_json, status,
      source_channel, created_at, updated_at) VALUES ($1, $2, 'cart', 'Saved checkout', '{}', '{}', 'active', 'test', $3, $3)`,
  [randomUUID(), buyer, now]);
  const target = await request();
  assert.deepEqual(await open(target), { status: "overlap", alerts: [{ id: old.id, label: old.label }],
    replaceable: { id: old.id, label: old.label } });
  const review = await held(target, { replaceSavedIntentId: old.id });
  assert.equal((await listBuyerSavedIntents(db, buyer)).length, 2);
  const on = await approveDemandAlert(db, buyer, review, binding, here);
  assert.equal(on.status, "on");
  assert.deepEqual((await listBuyerSavedIntents(db, buyer)).map(intent => intent.intentType), ["cart"]);
  assert.equal(await db.queryOne("SELECT 1 FROM buyer_notification_consents WHERE status<>'granted'"), undefined);
});

test("an uncertain overlap keeps the new alert off, and a search that cannot alert does not block it", async () => {
  await consent();
  await legacy("apple phone", false);
  await turnOn(await request("iPhone 12"));
  await legacy();
  const target = await request();
  const result = await open(target);
  assert.equal(result.status, "overlap");
  assert.equal("replaceable" in result, false);
  assert.equal(await notify(target.id), "none");
});

test("a failed removal leaves both the old search and the silent request", async () => {
  await consent();
  const old = await legacy();
  const target = await request();
  const review = await held(target, { replaceSavedIntentId: old.id });
  await db.execute(`CREATE OR REPLACE FUNCTION refuse_removal() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'fixture removal failure'; END $$`);
  await db.execute("CREATE TRIGGER refuse_removal BEFORE UPDATE ON buyer_saved_intents FOR EACH ROW EXECUTE FUNCTION refuse_removal()");
  try {
    await assert.rejects(approveDemandAlert(db, buyer, review, binding, here), /fixture removal failure/);
  } finally {
    await db.execute("DROP TRIGGER refuse_removal ON buyer_saved_intents");
  }
  assert.equal(await notify(target.id), "none");
  assert.equal((await listBuyerSavedIntents(db, buyer)).length, 1);
  assert.equal((await approveDemandAlert(db, buyer, review, binding, here)).status, "on");
});

test("a queued or unknown older send blocks the switch until its outcome is proved", async () => {
  await consent();
  const old = await legacy();
  const target = await request();
  await queuedLegacy(old.id);
  const replace = { replaceSavedIntentId: old.id };
  assert.deepEqual(await open(target, replace), { status: "send_in_progress" });
  const job = await claim();
  assert.deepEqual(await open(target, replace), { status: "send_in_progress" });
  await failOutboxCommand(db, job, new AmbiguousProviderError("timed out after accepting"), new Date().toISOString());
  assert.deepEqual(await open(target, replace), { status: "send_in_progress" });
  await db.execute("UPDATE outbox_commands SET status='completed' WHERE id=$1", [job.id]);
  assert.equal((await turnOn(target, replace)).requirements.notify, "each_match");
});

for (const [name, change] of [
  ["a removed search", (id: string) => db.execute("UPDATE buyer_saved_intents SET status='removed' WHERE id=$1", [id])],
  ["withdrawn consent", () => db.execute("UPDATE buyer_notification_consents SET status='withdrawn'")],
  ["a changed template version", () => db.execute("UPDATE buyer_notification_consents SET template_version='2'")],
  ["a changed template name", () => db.execute("UPDATE buyer_notification_consents SET template_name='other'")],
  ["a deleted search", (id: string) => db.execute("DELETE FROM buyer_saved_intents WHERE id=$1", [id])],
  ["a deleted consent", () => db.execute("DELETE FROM buyer_notification_consents")],
  ["a missing delivery", () => db.execute("DELETE FROM buyer_notification_deliveries")],
  ["a cancelled delivery", () => db.execute("UPDATE buyer_notification_deliveries SET status='cancelled'")],
  ["a changed number", () => db.execute("UPDATE users SET phone_number='+2348095920009' WHERE id=$1", [buyer])],
  ["STOP", () => command("stop")],
  ["nothing", async () => undefined],
] as const) {
  test(`the final claim of an older alert after ${name}`, async () => {
    const old = await legacy();
    await queuedLegacy(old.id);
    const job = await claim();
    await change(old.id);
    // Deleting a search or consent cascades to the delivery and leaves the command behind.
    assert.ok(await db.queryOne("SELECT 1 FROM outbox_commands WHERE id=$1", [job.id]));
    const sent: unknown[] = [];
    const provider = { ...mockWhatsAppProvider, name: "meta" as const, sendMessage: (message: WhatsAppOutboundMessage) => {
      sent.push(message);
      return { providerMessageId: randomUUID(), rawPayload: {} };
    } };
    // STOP cancels the command itself, so the claim that was already held must also finish without sending.
    const outcome = await deliverWhatsAppOutboxCommand(db, job as never, provider);
    assert.equal(sent.length, name === "nothing" ? 1 : 0);
    assert.equal(outcome.providerReference === `cancelled:${job.id}`, name !== "nothing");
    if (name === "nothing") await completeOutboxCommand(db, job.id, { providerReference: outcome.providerReference, response: {}, now: new Date().toISOString() });
    await db.execute("UPDATE users SET phone_number=$2 WHERE id=$1", [buyer, phone]);
  });
}

test("an older search that appears after the choice stops the new alert at dispatch", async () => {
  await consent();
  await turnOn(await request());
  await matchAll();
  await item();
  await matchAll();
  assert.equal((await intents()).length, 1);
  await legacy();
  await tick(true);
  assert.equal(messages.length, 0);
  assert.ok((await intents())[0].suppressed_reason);
});

test("a queued quote expiry alert has no saved search and still sends", async () => {
  await setBuyerNotificationConsent(db, { buyerId: buyer, purpose: "checkout_reminder", granted: true,
    templateName: "fixture_quote", templateVersion: "1" });
  const scheduled = await scheduleRetentionAlert(db, { buyerId: buyer, activation,
    fact: { triggerType: "quote_expiry", quoteId: "fixture-quote", expiresAt: new Date(Date.now() + 3600000).toISOString() } as never });
  assert.ok(scheduled.delivery, JSON.stringify(scheduled.blockedReasons));
  await queueDueRetentionAlert(db, { deliveryId: scheduled.delivery.id, provider: "mock", activation, now: scheduled.delivery.scheduledFor });
  const job = (await claimNextOutboxCommand(db, "legacy", { now: new Date(Date.now() + 172800000).toISOString() }))!;
  const sent: unknown[] = [];
  const outcome = await deliverWhatsAppOutboxCommand(db, job as never, { ...mockWhatsAppProvider, sendMessage: (message: WhatsAppOutboundMessage) => {
    sent.push(message);
    return { providerMessageId: randomUUID(), rawPayload: {} };
  } });
  assert.equal(sent.length, 1);
  assert.notEqual(outcome.providerReference, `cancelled:${job.id}`);
});

/** The worker and operator commands as production runs them, with a provider that only records. */
async function work(answer: () => void, sent: unknown[], at = 1000) {
  const provider = { ...mockWhatsAppProvider, name: "meta" as const, sendMessage: (message: WhatsAppOutboundMessage) => {
    sent.push(message);
    answer();
    return { providerMessageId: randomUUID(), rawPayload: {} };
  } };
  return (await runDurableWorkerOnce(db, { inbox: () => assert.fail("unexpected inbox"),
    outbox: async job => deliverWhatsAppOutboxCommand(db, job as never, provider),
  }, { workerId: randomUUID(), now: new Date(Date.now() + at).toISOString() })).outbox!;
}
const operator = { actorType: "admin" as const, actorId: "fixture-operator" };
const state = (id: string) => db.queryOne<{ command: string; delivery: string }>(
  `SELECT command.status AS command, delivery.status AS delivery FROM buyer_notification_deliveries delivery
     JOIN outbox_commands command ON command.id = delivery.outbox_command_id WHERE delivery.id = $1`, [id]);
const unknown = () => { throw new AmbiguousProviderError("timed out after accepting"); };
const rejected = (status: number) => () => { throw new ProviderResponseError("rejected", {}, status); };
const accepted = () => undefined;

/** Operator text can neither free the alert nor call it delivered. */
async function refusesOperator(id: string) {
  for (const outcome of ["failed", "succeeded"] as const) {
    await assert.rejects(resolveOutboxReconciliation(db, id, { outcome, providerReference: "wamid.fixture", note: "fixture claim",
      actor: operator }), /only from a verified provider receipt/);
  }
}
const succeeded = (id: string, providerReference: string) =>
  reconcileProviderCommandSucceeded(db, id, { providerReference, note: "fixture claim", actor: operator });
for (const [name, first] of [["a timeout", unknown], ["a 500 response", rejected(500)], ["a 408 response", rejected(408)]] as const) {
  test(`${name} waits for reconciliation, and a failed finding then frees the switch`, async () => {
    await consent();
    const old = await legacy();
    const delivery = await queuedLegacy(old.id);
    const target = await request();
    const replace = { replaceSavedIntentId: old.id };
    const sent: unknown[] = [];
    const job = await work(first, sent);
    assert.equal(job.status, "reconciling");
    await work(accepted, sent, 600_000);
    assert.deepEqual(await open(target, replace), { status: "send_in_progress" });
    // An operator replaying without proof sends nothing and leaves it reconcilable.
    await replayOutboxCommand(db, job.id, operator);
    assert.equal((await work(accepted, sent, 1_200_000)).status, "reconciling");
    assert.equal(sent.length, 1);
    await refusesOperator(job.id);
    assert.deepEqual(await open(target, replace), { status: "send_in_progress" });
    await receipt(db, sent[0] as WhatsAppOutboundMessage, { status: "failed" });
    assert.equal((await state(delivery))!.delivery, "failed");
    assert.equal((await turnOn(target, replace)).requirements.notify, "each_match");
    await work(accepted, sent, 1_800_000);
    assert.equal(sent.length, 1);
  });
}

test("a supplied provider reference is never enough to call a saved search alert delivered", async () => {
  await consent();
  const sent: unknown[] = [];
  const earlier = await queuedLegacy((await legacy("sandals")).id);
  const delivered = await work(accepted, sent);
  assert.equal((await state(earlier))!.delivery, "delivered");
  const used = (await db.queryOne<{ reference: string }>(
    "SELECT provider_reference AS reference FROM buyer_notification_deliveries WHERE id=$1", [earlier]))!.reference;

  const old = await legacy();
  const delivery = await queuedLegacy(old.id);
  const job = await work(unknown, sent, 600_000);
  assert.equal(job.status, "reconciling");
  assert.notEqual(job.id, delivered.id);
  // Unmatched, and the reference another command already holds.
  for (const reference of ["wamid.made-up", used]) {
    await assert.rejects(succeeded(job.id, reference), /only from a verified provider receipt/);
  }
  assert.deepEqual(await state(delivery), { command: "reconciling", delivery: "reconciling" });
  await assert.rejects(succeeded(delivered.id, used), /Only reconciling/);
  await replayOutboxCommand(db, job.id, operator);
  await work(accepted, sent, 1_200_000);
  assert.equal(sent.length, 2);
  assert.deepEqual(await open(await request(), { replaceSavedIntentId: old.id }), { status: "overlap",
    alerts: (await listBuyerSavedIntents(db, buyer)).map(({ id, label }) => ({ id, label })) });
});

test("a reclaimed lease after a crash mid-send goes to reconciliation without sending again", async () => {
  const delivery = await queuedLegacy((await legacy()).id);
  const job = await claim();
  const sent: unknown[] = [];
  await assert.rejects(deliverWhatsAppOutboxCommand(db, job as never, { ...mockWhatsAppProvider, name: "meta" as const, sendMessage: (message: WhatsAppOutboundMessage) => {
    sent.push(message);
    return unknown();
  } }));
  // The worker dies here without recording the outcome.
  await work(accepted, sent, 3_600_000);
  assert.equal(sent.length, 1);
  assert.deepEqual(await state(delivery), { command: "reconciling", delivery: "reconciling" });
});

test("a 400 rejection allows one more attempt", async () => {
  const delivery = await queuedLegacy((await legacy()).id);
  const sent: unknown[] = [];
  const job = await work(rejected(400), sent);
  await replayOutboxCommand(db, job.id, operator);
  await work(accepted, sent, 600_000);
  assert.equal(sent.length, 2);
  assert.deepEqual(await state(delivery), { command: "completed", delivery: "delivered" });
});

/** One alert whose result is unknown, and what was handed to the provider. */
async function unknownAlert() {
  const old = await legacy();
  const delivery = await queuedLegacy(old.id);
  const sent: WhatsAppOutboundMessage[] = [];
  const job = await work(unknown, sent);
  assert.equal(job.status, "reconciling");
  return { old, delivery, sent, job };
}
const unsettled = { command: "reconciling", delivery: "reconciling" };

test("a signed delivery receipt settles an unknown alert once and it is never sent again", async () => {
  const { delivery, sent, job } = await unknownAlert();
  assert.match(sent[0].commandContext!.statusCallbackData!, /^neo-retention:[0-9a-f-]{36}$/);
  await receipt(db, sent[0]);
  assert.deepEqual(await state(delivery), { command: "completed", delivery: "delivered" });
  // A repeat, and a later contradicting report, change nothing.
  await receipt(db, sent[0]);
  await receipt(db, sent[0], { status: "failed" });
  assert.deepEqual(await state(delivery), { command: "completed", delivery: "delivered" });
  await assert.rejects(replayOutboxCommand(db, job.id, operator));
  await work(accepted, sent, 1_200_000);
  assert.equal(sent.length, 1);
});

test("a signed failure receipt allows one new attempt, and the old receipt cannot settle it", async () => {
  const { delivery, sent, job } = await unknownAlert();
  await receipt(db, sent[0], { status: "failed" });
  await receipt(db, sent[0], { status: "failed" });
  assert.deepEqual(await state(delivery), { command: "dead_letter", delivery: "failed" });
  await work(accepted, sent, 600_000);
  assert.equal(sent.length, 1);
  await replayOutboxCommand(db, job.id, operator);
  await work(unknown, sent, 1_200_000);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[1].commandContext!.statusCallbackData, sent[0].commandContext!.statusCallbackData);
  // The first attempt's receipt arrives late.
  await receipt(db, sent[0]);
  await receipt(db, sent[0], { status: "failed" });
  assert.deepEqual(await state(delivery), unsettled);
  await receipt(db, sent[1], { reference: "wamid.second" });
  assert.deepEqual(await state(delivery), { command: "completed", delivery: "delivered" });
});

test("a receipt that does not match the original attempt leaves the outcome unknown", async () => {
  const earlier = await queuedLegacy((await legacy("sandals")).id);
  const done: unknown[] = [];
  await work(accepted, done);
  const used = (await db.queryOne<{ reference: string }>(
    "SELECT provider_reference AS reference FROM buyer_notification_deliveries WHERE id=$1", [earlier]))!.reference;
  const { delivery, sent } = await unknownAlert();
  const wrong: [string, ReceiptChange, ...ReceiptChange[]][] = [
    ["no token", { callback: "neo-retention:not-a-token" }],
    ["another token", { callback: `neo-retention:${randomUUID()}` }],
    ["another account", { account: "other-business" }],
    ["another number", { number: "other-number" }],
    ["another environment", { environment: "local" }],
    ["another recipient", { recipient: "2348095920999" }],
    ["a reference already used", { reference: used }],
    ["delivered and failed at once", { status: "delivered" }, { status: "failed" }],
    ["two references at once", { reference: "wamid.one" }, { reference: "wamid.two" }],
  ];
  for (const [name, change, ...more] of wrong) {
    // The callback already refuses a number that is not registered here.
    const answered = receipt(db, sent[0], change, ...more);
    if (change.account || change.number || change.environment) await assert.rejects(answered, /not registered/);
    else await answered;
    assert.deepEqual(await state(delivery), unsettled, name);
  }
  await assert.rejects(receipt(db, sent[0], { signature: "forged" }), /signature/);
  assert.deepEqual(await state(delivery), unsettled);
  await receipt(db, sent[0]);
  assert.deepEqual(await state(delivery), { command: "completed", delivery: "delivered" });
});

test("sent only binds the reference: the alert stays protected until delivered or read", async () => {
  await consent();
  const { old, delivery, sent, job } = await unknownAlert();
  await receipt(db, sent[0], { status: "sent" });
  await receipt(db, sent[0], { status: "sent" });
  assert.deepEqual(await state(delivery), unsettled);
  assert.deepEqual(await open(await request(), { replaceSavedIntentId: old.id }), { status: "send_in_progress" });
  await replayOutboxCommand(db, job.id, operator);
  assert.equal((await work(accepted, sent, 1_200_000)).status, "reconciling");
  assert.equal(sent.length, 1);
  // Another message can no longer settle it.
  await receipt(db, sent[0], { reference: "wamid.other" });
  assert.deepEqual(await state(delivery), unsettled);
  await receipt(db, sent[0]);
  assert.deepEqual(await state(delivery), { command: "completed", delivery: "delivered" });
});

test("sent followed by failed records the failure and allows one new attempt", async () => {
  const { delivery, sent, job } = await unknownAlert();
  await receipt(db, sent[0], { status: "sent" });
  await receipt(db, sent[0], { status: "failed" });
  assert.deepEqual(await state(delivery), { command: "dead_letter", delivery: "failed" });
  await replayOutboxCommand(db, job.id, operator);
  await work(accepted, sent, 600_000);
  assert.equal(sent.length, 2);
  assert.deepEqual(await state(delivery), { command: "completed", delivery: "delivered" });
});

for (const [name, first, second, expected] of [
  ["sent with delivered", "sent", "delivered", { command: "completed", delivery: "delivered" }],
  ["sent with read", "sent", "read", { command: "completed", delivery: "delivered" }],
  ["sent with failed", "sent", "failed", { command: "dead_letter", delivery: "failed" }],
] as const) {
  test(`one callback carrying ${name} for the same message follows the later status`, async () => {
    const { delivery, sent } = await unknownAlert();
    await receipt(db, sent[0], { status: first }, { status: second });
    assert.deepEqual(await state(delivery), expected);
  });
}

for (const [name, first] of [["a timeout", unknown], ["a 500 response", rejected(500)], ["a 400 rejection", rejected(400)]] as const) {
  test(`after ${name} another search's alert is still sent`, async () => {
    const one = await queuedLegacy((await legacy()).id);
    const two = await queuedLegacy((await legacy("sandals")).id);
    const sent: unknown[] = [];
    const job = await work(first, sent);
    const next = await work(accepted, sent, 600_000);
    assert.notEqual(next.id, job.id);
    assert.equal(sent.length, 2);
    assert.deepEqual(await state(two), { command: "completed", delivery: "delivered" });
    assert.equal((await state(one))!.command, name === "a 400 rejection" ? "dead_letter" : "reconciling");
  });
}

test("a later alert for the same search waits for the unknown one without holding up another search", async () => {
  const search = (await legacy()).id;
  const lost = await queuedLegacy(search);
  const same = await queuedLegacy(search);
  const different = await queuedLegacy((await legacy("sandals")).id);
  const sent: WhatsAppOutboundMessage[] = [];
  await work(unknown, sent);
  const provider = { ...mockWhatsAppProvider, name: "meta" as const, sendMessage: (message: WhatsAppOutboundMessage) => {
    sent.push(message);
    return { providerMessageId: randomUUID(), rawPayload: {} };
  } };
  const drain = async (at: number) => {
    while ((await runDurableWorkerOnce(db, { inbox: () => assert.fail("unexpected inbox"),
      outbox: async job => deliverWhatsAppOutboxCommand(db, job as never, provider),
    }, { workerId: randomUUID(), now: new Date(Date.now() + at).toISOString() })).outbox) { /* until idle */ }
  };
  await drain(600_000);
  assert.equal(sent.length, 2);
  assert.deepEqual(await state(lost), unsettled);
  assert.deepEqual(await state(same), { command: "pending", delivery: "queued" });
  assert.deepEqual(await state(different), { command: "completed", delivery: "delivered" });
  await receipt(db, sent[0]);
  await drain(1_200_000);
  assert.equal(sent.length, 3);
  assert.deepEqual(await state(same), { command: "completed", delivery: "delivered" });
});

/** A checkout reminder, which has no saved search. */
async function queuedCheckout() {
  await setBuyerNotificationConsent(db, { buyerId: buyer, purpose: "checkout_reminder", granted: true,
    templateName: "fixture_quote", templateVersion: "1" });
  const scheduled = await scheduleRetentionAlert(db, { buyerId: buyer, activation,
    fact: { triggerType: "quote_expiry", quoteId: randomUUID(), expiresAt: new Date(Date.now() + 3600000).toISOString() } as never });
  assert.ok(scheduled.delivery, JSON.stringify(scheduled.blockedReasons));
  await queueDueRetentionAlert(db, { deliveryId: scheduled.delivery.id, provider: "meta", activation, now: scheduled.delivery.scheduledFor });
  return scheduled.delivery.id;
}
/** Past quiet hours and every due time. */
const DUE = 172_800_000;

test("an unknown checkout reminder still holds the next one and keeps the operator recovery it had", async () => {
  const one = await queuedCheckout();
  const two = await queuedCheckout();
  const sent: WhatsAppOutboundMessage[] = [];
  const job = await work(unknown, sent, DUE);
  assert.equal(job.status, "reconciling");
  assert.equal(sent[0].commandContext!.statusCallbackData, undefined);
  assert.equal(await work(accepted, sent, DUE + 600_000), undefined);
  assert.deepEqual(await state(two), { command: "pending", delivery: "queued" });
  await resolveOutboxReconciliation(db, job.id, { outcome: "failed", note: "fixture receipt", actor: operator });
  assert.equal((await state(one))!.command, "dead_letter");
  await work(accepted, sent, DUE + 1_200_000);
  assert.deepEqual(await state(two), { command: "completed", delivery: "delivered" });
});

test("an unknown checkout reminder and what waits behind it do not hold saved search alerts", async () => {
  await queuedCheckout();
  const waiting = await queuedCheckout();
  const search = await queuedLegacy((await legacy()).id);
  const sent: unknown[] = [];
  await work(unknown, sent, DUE);
  await work(accepted, sent, DUE + 600_000);
  assert.deepEqual(await state(search), { command: "completed", delivery: "delivered" });
  assert.deepEqual(await state(waiting), { command: "pending", delivery: "queued" });
});

test("a receipt ahead of the attempt's own result is asked for again", async () => {
  const delivery = await queuedLegacy((await legacy()).id);
  const job = await claim();
  const sent: WhatsAppOutboundMessage[] = [];
  await assert.rejects(deliverWhatsAppOutboxCommand(db, job as never, { ...mockWhatsAppProvider, name: "meta" as const, sendMessage: (message: WhatsAppOutboundMessage) => {
    sent.push(message);
    return unknown();
  } }), AmbiguousProviderError);
  await assert.rejects(receipt(db, sent[0]), /could not be recorded/);
  await failOutboxCommand(db, job, new AmbiguousProviderError("recorded late"), new Date(Date.now() + 2000).toISOString());
  await receipt(db, sent[0]);
  assert.deepEqual(await state(delivery), { command: "completed", delivery: "delivered" });
  assert.equal(sent.length, 1);
});

for (const [name, change] of [
  ["deleted", "DELETE FROM buyer_notification_deliveries WHERE id=$1"],
  ["cancelled", "UPDATE buyer_notification_deliveries SET status='cancelled' WHERE id=$1"],
  ["claimed by another attempt", "UPDATE buyer_notification_deliveries SET send_started_at='2026-01-01T00:00:00.000Z' WHERE id=$1"],
] as const) {
  test(`a delivery ${name} while the final claim waits for it is never sent`, async () => {
    const delivery = await queuedLegacy((await legacy()).id);
    const job = await claim();
    const sent: unknown[] = [];
    const other = connect();
    let outcome: Promise<{ providerReference: string }> | undefined;
    try {
      await other.transaction(async tx => {
        await tx.execute(change, [delivery]);
        // The claim still sees the old row, then has to wait for this transaction to finish.
        outcome = deliverWhatsAppOutboxCommand(db, job as never, { ...mockWhatsAppProvider, name: "meta" as const, sendMessage: (message: WhatsAppOutboundMessage) => {
          sent.push(message);
          return { providerMessageId: randomUUID(), rawPayload: {} };
        } });
        outcome.catch(() => undefined);
        for (let waited = 0; !await tx.queryOne("SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))"); waited++) {
          assert.ok(waited < 200, "the claim never waited for the delivery");
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      });
      if (name === "claimed by another attempt") await assert.rejects(outcome!, AmbiguousProviderError);
      else assert.equal((await outcome!).providerReference, `cancelled:${job.id}`);
    } finally {
      await other.close();
    }
    assert.equal(sent.length, 0);
  });
}
