import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { itemMatchRelevance, itemMatchingQueue } from "../src/commerce/item-matching";
import { approveDemandAlert, openDemandAlertReview } from "../src/neo-core/demand-alerts";
import {
  approveDemandReview, changeDemandRequest, createDemandRequest, getDemandRequest, openDemandReview, type DemandAlertChoice, type DemandRequest,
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
  recordNotificationIngress, recordProviderMarketingOptOut, setNotificationPause, setNotificationPurposeConsent,
  setNotificationWeekendsOnly,
} from "../src/shared/notifications/preferences";
import { weekendHold } from "../src/shared/notifications/time";
import { sweepNotificationDigests } from "../src/shared/notifications/store";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../src/shared/notifications/templates";
import { createNotificationWhatsAppAdapter } from "../src/shared/notifications/whatsapp";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createDomainQueueDirectory, dispatchDomainOutbox } from "../src/shared/platform/domain-queue";
import { deliverWhatsAppOutboxCommand, reconcileProviderCommandSucceeded } from "../src/shared/provider-runtime";
import { queueDueRetentionAlert, scheduleRetentionAlert } from "../src/shared/retention-notifications";
import { handleSavedRequestTurn } from "../../../whatsapp/neo-commerce/src/saved-requests";
import { listBuyerSavedIntents, saveBuyerIntent, setBuyerNotificationConsent } from "../src/shared/saved-intents";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { alertRoute, receipt, type ReceiptChange } from "./neo-demand-receipt-fixture";
import { approvePersonalItem } from "./personal-approval-fixture";
import "./support/block-network";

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
async function item(name = "iPhone 13", extra: Record<string, unknown> = {}) {
  const reference = randomUUID();
  const facts = { name, condition: "used", area: "Tanke", quantity: 1, fulfilment: "pickup", faults: [], priceKobo: 500000, ...extra };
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

test("the weekend is Saturday and Sunday in Lagos, whatever the server clock says", () => {
  // 2027-01-01 is a Friday; Lagos is UTC+1.
  assert.equal(weekendHold("2027-01-01T22:59:59.000Z"), "2027-01-01T23:00:00.000Z");
  assert.equal(weekendHold("2027-01-01T23:00:00.000Z"), undefined);
  assert.equal(weekendHold("2027-01-03T22:59:59.000Z"), undefined);
  assert.equal(weekendHold("2027-01-03T23:00:00.000Z"), "2027-01-08T23:00:00.000Z");
});

/** The next Tuesday, 10:00 UTC (11:00 in Lagos). */
function onTuesday() {
  const day = new Date(Date.now() + 86400000);
  while (day.getUTCDay() !== 2) day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10) + "T10:00:00.000Z";
}
async function at(instant: string) {
  now = instant;
  await db.execute("UPDATE neo_notification_templates SET last_verified_at=NULL");
  await saveNotificationTemplateSnapshot(db, route, [{ name: "fixture_match", language: "en", version: 1,
    status: "approved", category: "marketing", bodyVariableCount: 1, quickReplyIndices: [] }], later(-60));
}
const held2 = () => db.query<{ state: string; reason: string | null }>(
  "SELECT state, reason_code AS reason FROM neo_notification_deliveries ORDER BY created_at, id");
/** Saturday 08:00 in Lagos, after the default quiet hours. */
const saturday = () => new Date(Date.parse(now.slice(0, 10) + "T07:00:00.000Z") + 4 * 86400000).toISOString();

for (const frequency of ["each_match", "daily_digest"] as const) {
  test(`weekends only holds a weekday ${frequency} alert at send time and sends it once on Saturday`, async () => {
    await at(onTuesday());
    await consent();
    await turnOn(await request(), { frequency });
    await matchAll();
    await setNotificationWeekendsOnly(db, buyer, purpose, true);
    await item();
    await matchAll();
    if (frequency === "daily_digest") await at(new Date(Date.parse(now) + 86400000).toISOString());
    const weekday = now;
    if (frequency === "daily_digest") await sweepNotificationDigests(db, now);
    await tick(true);
    assert.equal(messages.length, 0);
    assert.deepEqual(await held2(), [{ state: "deferred", reason: "weekends_only" }]);
    await at(new Date(Date.parse(saturday()) - (frequency === "daily_digest" ? 86400000 : 0)).toISOString());
    assert.ok(now > weekday);
    await tick(true);
    assert.equal(messages.length, 1);
  });
}

for (const [name, change] of [
  ["STOP", () => command("stop")],
  ["a pause", () => setNotificationPause(db, buyer, { purpose }, "9999-01-01T00:00:00.000Z")],
] as const) {
  test(`${name} after a weekend hold means nothing is sent on Saturday`, async () => {
    await at(onTuesday());
    await consent();
    await turnOn(await request());
    await matchAll();
    await setNotificationWeekendsOnly(db, buyer, purpose, true);
    await item();
    await matchAll();
    await tick(true);
    await change();
    await at(saturday());
    await tick(true);
    assert.equal(messages.length, 0);
  });
}

test("allowing any day again releases a weekend hold", async () => {
  await at(onTuesday());
  await consent();
  await turnOn(await request());
  await matchAll();
  await setNotificationWeekendsOnly(db, buyer, purpose, true);
  await item();
  await matchAll();
  await tick(true);
  assert.equal(messages.length, 0);
  await setNotificationWeekendsOnly(db, buyer, purpose, false);
  await tick(true);
  assert.equal(messages.length, 1);
});

test("a weekend choice survives STOP and a later opt-in, and grants nothing by itself", async () => {
  await setNotificationWeekendsOnly(db, buyer, purpose, true);
  assert.deepEqual(await getNotificationPermission(db, buyer, "purpose", purpose),
    { granted: false, pausedUntil: undefined, weekendsOnly: true });
  await consent();
  await command("stop");
  const after = await getNotificationPermission(db, buyer, "purpose", purpose);
  assert.deepEqual([after!.granted, after!.weekendsOnly], [false, true]);
});

test("chat alone takes the Tanke sentence to one alert, and STOP ends it", async () => {
  const chat = (body: string, extra: { controlId?: string; prompt?: string } = {}) => db.transaction(async (tx) => (await handleSavedRequestTurn(tx, {
    participantId: buyer, tenantId: "neo", routeBinding: binding, inboundEventId: randomUUID(), body, alertsAvailable: true, ...extra,
  }))!);
  const tap = (reply: Awaited<ReturnType<typeof chat>>, title: string) => {
    const controlId = reply.controls.find((control) => control.title === title)!.id;
    return chat(controlId, { controlId });
  };
  const asked = await chat("I’m looking for a fairly used iPhone 13, 128GB, under ₦370k around Tanke, Ilorin. Let me know when you find one.");
  const saved = await tap(await chat("Tanke only", { prompt: asked.prompt }), "Confirm");
  await tap(await tap(saved, "Tell me at once"), "Turn on alerts");
  await matchAll(); // The request's own jobs run before the listing exists; a later listing is then immediate.
  await item("iPhone 13", { storageGB: 128, priceKobo: 35_000_000 });
  await matchAll();
  assert.equal((await tick(true))?.status, "completed");
  assert.equal(messages.length, 1);
  await command("stop");
  await item("iPhone 13", { storageGB: 128, priceKobo: 34_000_000 });
  await matchAll();
  assert.equal(await tick(true), undefined);
  assert.equal(messages.length, 1);
});

test("the buyer's tap records no consent while an older saved search already alerts", async () => {
  const target = await request();
  await legacy();
  const review = await openDemandReview(db, buyer, { tenantId: "neo", routeBinding: binding, action: "alerts",
    requestId: target.id, expectedVersion: target.version, choice: { frequency: "each_match" } });
  const result = await approveDemandAlert(db, buyer, review.id, binding, { available: true, grantConsent: true });
  assert.equal(result.status, "overlap");
  assert.equal(await getNotificationPermission(db, buyer, "purpose", purpose), undefined);
  assert.equal(await notify(target.id), "none");
});

async function allowFixtureRate() {
  await db.execute(`INSERT INTO neo_cost_rates (id,provider,product,model,operation,market,category,unit,currency,effective_at,
    tiers,monthly_free_units,source_url,verified_on,confidence) VALUES ('scope','meta','whatsapp','','send','NG','marketing','message','NGN',
    '2026-10-01','[{"from":"0","minorPerUnit":"7"}]',0,'https://pricing.example.test','2026-10-01','verified') ON CONFLICT (id) DO NOTHING`);
}

test("item alert composition restricts matching, claims, delivery and receipts to the opted-in route and buyer", async () => {
  const { composeItemAlerts } = await import("../src/entry/item-alerts");
  const { notificationQueue } = await import("../src/shared/notifications/dispatch");
  const { isApprovedPublication } = await import("../src/commerce/publication-approval");
  const site = { tenantId: "neo", origin: "https://localhost" };
  const env = { APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: true, STAGING_ALLOWED_RECIPIENT_PHONES: [phone],
    CLOSED_BETA_PHONE_NUMBERS: [phone, "+2348095920001"] } as import("../src/shared/env").RuntimeEnv;
  const directory = new Map([[alertRoute.routeId, alertRoute]]);
  const providers = new Map([[alertRoute.routeId, { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) {
    messages.push(message);
    return { providerMessageId: "wamid.fixture", rawPayload: {} };
  } }]]);
  let budget = true;
  const permission = { routeId: alertRoute.routeId, allowsCost: async (_tx: AppDatabase, recipient: string, price: number) =>
    budget && recipient === phone && price === 7 };
  const compose = (config = env) => composeItemAlerts(db, config, site, directory, providers, new Map(), permission);
  assert.equal(composeItemAlerts(db, env, site, directory, providers, new Map()), undefined);
  assert.equal(compose({ ...env, APP_ENV: "production" }), undefined);
  assert.equal(compose({ ...env, APP_ENV: "staging" }), undefined);
  // Tester lists and open access no longer decide who may be alerted. Consent, budget and qualification do.
  const unlisted = { ...env, STAGING_OPEN_ACCESS_ENABLED: true, STAGING_ALLOWED_RECIPIENT_PHONES: undefined, CLOSED_BETA_PHONE_NUMBERS: [] };
  assert.equal(composeItemAlerts(db, unlisted, site, directory, providers, new Map()), undefined, "no approval, no alerts");
  assert.ok(compose(unlisted));
  assert.equal("recipients" in compose(unlisted)!.scope, false);
  const alerts = compose(unlisted)!;
  assert.equal(await alerts.available(alertRoute, phone), false);
  await proposeNotificationTemplate(db, alertRoute, { name: "fixture_scoped", language: "en", version: 1, purpose, category: "marketing",
    eventTypes: ["item_match"], variables: [{ field: "count", maxLength: 3, sensitivity: "public" }], quickReplies: [] });
  const refresh = (at: string) => saveNotificationTemplateSnapshot(db, alertRoute, [{ name: "fixture_scoped", language: "en", version: 1,
    status: "approved", category: "marketing", bodyVariableCount: 1, quickReplyIndices: [] }], at);
  await refresh(new Date().toISOString());
  assert.equal(await alerts.available(alertRoute, phone), false);
  await allowFixtureRate();
  assert.equal(await alerts.available(alertRoute, phone), true);
  const unavailable = composeItemAlerts(db, env, site, directory, providers, new Map(), {
    routeId: alertRoute.routeId, allowsCost: async () => { throw new Error("Budget check offline"); },
  });
  assert.equal(await unavailable?.available(alertRoute, phone), false);
  assert.equal(await alerts.available(alertRoute, "+2348095920001"), false);
  assert.equal(await alerts.available({ ...alertRoute, addressId: "other" }, phone), false);
  budget = false;
  assert.equal(await alerts.available(alertRoute, phone), false);
  budget = true;
  await refresh(later(-1));
  await db.execute("UPDATE neo_notification_windows SET route_id=$1,route_binding=$2 WHERE participant_id=$3",
    [alertRoute.routeId, notificationRouteBinding(alertRoute), buyer]);
  const worker = (instance = alerts) => {
    const queues = createDomainQueueDirectory(itemMatchingQueue(isApprovedPublication, instance.matching),
      notificationQueue({ ...instance.runtime, clock }));
    return runDurableWorkerOnce(db, { notificationsEnabled: instance.scope, inbox: () => assert.fail("unexpected inbox"),
      outbox: async job => { await dispatchDomainOutbox(db, queues, job); } }, { workerId: randomUUID(), now, clock }).then(r => r.outbox);
  };
  await consent();
  await turnOn(await request());
  for (let i = 0; i < 2; i++) assert.equal((await worker())?.commandType, "match_demand");
  assert.equal(await worker(), undefined);
  const publish = async () => {
    const reference = await item();
    const alias = randomUUID().replaceAll("-", "");
    await db.execute("INSERT INTO personal_item_links(alias,tenant_id,reference) VALUES ($1,'neo',$2)", [alias, reference]);
    assert.equal((await worker())?.status, "completed");
    return alias;
  };
  const alias = await publish();
  assert.equal((await intents()).length, 1);
  assert.equal(await worker({ ...alerts, scope: { ...alerts.scope, routeId: route.routeId } }), undefined);
  assert.equal((await worker(compose(unlisted)!))?.status, "completed");
  assert.equal(messages.length, 1);
  assert.equal(messages[0].toPhoneNumber, phone);
  assert.ok(JSON.stringify(messages[0].template).includes(site.origin + "/i/" + alias + "/v/1"));
  const delivery = () => db.queryOne<{ state: string }>("SELECT state FROM neo_notification_deliveries LIMIT 1");
  assert.equal((await delivery())?.state, "accepted");
  await receipt(db, messages[0], { recipient: "2348095920001" });
  assert.equal((await delivery())?.state, "accepted");
  await receipt(db, messages[0]);
  await receipt(db, messages[0]);
  assert.equal((await delivery())?.state, "delivered");
  assert.equal(await worker(), undefined);
  await publish();
  budget = false;
  await worker();
  assert.equal(messages.length, 1);
  assert.ok(await db.queryOne("SELECT 1 FROM neo_notification_deliveries WHERE reason_code='budget_unavailable'"));
  budget = true;
  const revoked = await publish();
  await db.execute("UPDATE personal_item_links SET revoked_at=now() WHERE alias=$1", [revoked]);
  assert.equal((await worker())?.status, "completed");
  assert.ok((await intents()).some(row => row.suppressed_reason === "no_public_link"));
  assert.equal(messages.length, 1);
  await publish();
  assert.ok(await db.queryOne("SELECT 1 FROM neo_notification_deliveries WHERE state='queued'"));
  await command("stop");
  await worker();
  assert.equal(messages.length, 1);
  assert.equal(await alerts.available({ ...alertRoute, enabled: false }, phone), false);
});

test("item alert composition leaves unrelated digests and queued messages untouched", async () => {
  const { publishNotificationIntent, sweepNotificationDigests } = await import("../src/shared/notifications/store");
  const scope = { routeId: route.routeId };
  await consent();
  await item();
  const target = await request();
  await matchAll();
  await turnOn(target);
  await matchAll();
  assert.deepEqual((await intents()).map(row => row.mode), ["daily_digest"]);
  for (const mode of ["daily_digest", "immediate"] as const) {
    await publishNotificationIntent(db, {
      version: 1, participantId: buyer, routeId: route.routeId, eventType: "task_progress", data: { phase: "completed", count: 1 },
      purpose: "task_updates", priority: "normal", delivery: { mode }, expiresAt: later(7200),
      deduplicationKey: randomUUID(), correlationId: randomUUID(), sensitivity: "public", language: "en",
      cost: { estimatedMinor: 0, currency: "NGN" },
    }, later(-2880));
  }
  const due = later(1440);
  assert.equal(await sweepNotificationDigests(db, due, 20, { ...scope, routeId: alertRoute.routeId }), 0);
  assert.equal(await sweepNotificationDigests(db, due, 20, scope), 1);
  assert.equal(await sweepNotificationDigests(db, due, 20, scope), 0);
  assert.ok(await db.queryOne("SELECT 1 FROM neo_notification_intents WHERE purpose='task_updates' AND delivery_id IS NULL AND digest_due_at <= $1", [due]));
  const claim = await claimNextOutboxCommand(db, "scoped", { now: due, includeNotifications: scope });
  assert.ok(claim);
  assert.ok(await db.queryOne(`SELECT 1 FROM neo_notification_intents i JOIN neo_notification_deliveries d ON d.id=i.delivery_id
    WHERE d.outbox_id=$1 AND i.purpose='item_match_alerts'`, [claim.id]));
  assert.equal(await claimNextOutboxCommand(db, "scoped", { now: due, includeNotifications: scope }), undefined);
  const generic = await claimNextOutboxCommand(db, "generic", { now: due, includeNotifications: true });
  assert.equal(generic?.attempts, 1);
});

test("item alert composition runs through the server worker with generic dispatch off", async () => {
  const { once } = await import("node:events");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { readEnv } = await import("../src/shared/env");
  const { createAppServer } = await import("../src/entry/dev-server");
  const { whatsappRouteDirectoryFromEnv } = await import("../src/shared/whatsapp-routing");
  const { setNotificationPreferences } = await import("../src/shared/notifications/preferences");
  const env = readEnv({ APP_ENV: "test", DATABASE_URL: testPostgresDatabaseUrl(), MOCK_WHATSAPP_PROVIDER: "true",
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: "12345", META_WHATSAPP_PHONE_NUMBER_ID: "12346",
    CLOSED_BETA_PHONE_NUMBERS: phone });
  env.STAGING_ALLOWED_RECIPIENT_PHONES = [phone];
  const target = [...whatsappRouteDirectoryFromEnv(env)!.values()][0];
  now = new Date().toISOString();
  await consent();
  await setNotificationPreferences(db, buyer, { quietFrom: 0, quietTo: 0 });
  await db.execute("UPDATE neo_notification_windows SET route_id=$1,route_binding=$2,last_inbound_at=$3 WHERE participant_id=$4",
    [target.routeId, notificationRouteBinding(target), now, buyer]);
  await proposeNotificationTemplate(db, target, { name: "fixture_server", language: "en", version: 1, purpose, category: "marketing",
    eventTypes: ["item_match"], variables: [{ field: "count", maxLength: 3, sensitivity: "public" }], quickReplies: [] });
  await saveNotificationTemplateSnapshot(db, target, [{ name: "fixture_server", language: "en", version: 1,
    status: "approved", category: "marketing", bodyVariableCount: 1, quickReplyIndices: [] }], now);
  await allowFixtureRate();
  await turnOn(await request());
  now = new Date().toISOString();
  await matchAll();
  const reference = await item();
  const alias = randomUUID().replaceAll("-", "");
  await db.execute("INSERT INTO personal_item_links(alias,tenant_id,reference) VALUES ($1,'neo',$2)", [alias, reference]);
  const server = createAppServer({ db, env, savedRequestsEnabled: true, publicItems: { tenantId: "neo", origin: "https://localhost" },
    itemAlertPermission: { routeId: target.routeId, allowsCost: async (_tx, recipient, price) => recipient === phone && price === 7 },
    whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) {
      messages.push(message);
      return { providerMessageId: "wamid.server" };
    } } });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    for (let n = 0; n < 100 && !await db.queryOne("SELECT 1 FROM neo_notification_deliveries WHERE state='accepted'"); n++) await delay(100);
    assert.deepEqual(messages.map(m => m.toPhoneNumber), [phone]);
    assert.ok(JSON.stringify(messages[0].template).includes("https://localhost/i/" + alias + "/v/1"));
    assert.ok(await db.queryOne("SELECT 1 FROM neo_notification_deliveries WHERE state='accepted'"));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("item alert composition blocks missing and revoked certification before spending", async () => {
  const { composeItemAlerts } = await import("../src/entry/item-alerts");
  const candidate = defineChannelRoute({ ...alertRoute, environment: "staging" });
  const env = { APP_ENV: "staging", PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-fixture", MOCK_WHATSAPP_PROVIDER: false, STAGING_SAVED_REQUESTS_ENABLED: true,
    STAGING_PERSONAL_ITEMS_ENABLED: true, META_WHATSAPP_BUSINESS_ACCOUNT_ID: candidate.accountId,
    META_WHATSAPP_PHONE_NUMBER_ID: candidate.addressId, STAGING_ALLOWED_RECIPIENT_PHONES: [phone],
    CLOSED_BETA_PHONE_NUMBERS: [phone] } as import("../src/shared/env").RuntimeEnv;
  const site = { origin: "https://example.invalid", tenantId: candidate.tenantId, deployed: true as const };
  const providers = new Map([[candidate.routeId, { ...mockWhatsAppProvider, name: "meta" as const,
    sendMessage() { return assert.fail("Unexpected provider call"); } }]]);
  const routes = new Map([[candidate.routeId, candidate]]);
  let checks = 0;
  const permission = { routeId: candidate.routeId, allowsCost: async () => { checks++; return true; }, reserve: async () => true };
  assert.equal(composeItemAlerts(db, env, site, routes, providers, new Map([[candidate.routeId, { provider: "meta",
    capability: "whatsapp" as const, environment: "staging-fixture", adapterVersion: "fixture", callbackUrl: "https://example.invalid/webhooks/whatsapp",
    credentialVersion: candidate.operationalProfile.credentialVersion }]]), { routeId: candidate.routeId, allowsCost: async () => true }),
  undefined, "staging needs a reservation, not only a check");
  assert.equal(composeItemAlerts(db, env, site, routes, providers, new Map(), permission), undefined);
  const targets = new Map([[candidate.routeId, { provider: "meta", capability: "whatsapp" as const, environment: "staging-fixture",
    adapterVersion: "fixture", callbackUrl: "https://example.invalid/webhooks/whatsapp",
    credentialVersion: candidate.operationalProfile.credentialVersion }]]);
  const alerts = composeItemAlerts(db, env, site, routes, providers, targets, permission);
  assert.ok(alerts);
  assert.equal(await alerts.available(candidate, phone), false);
  assert.equal(checks, 0);
  const { recordProviderCertification, requiredCertificationChecks, revokeProviderCertification } = await import("../src/shared/provider-certification");
  const actor = { actorType: "system" as const, actorId: "fixture" };
  const at = new Date().toISOString();
  const certification = await recordProviderCertification(db, {
    actor, target: targets.get(candidate.routeId)!, idempotencyKey: randomUUID(),
    startedAt: at, completedAt: at, expiresAt: new Date(Date.now() + 3600000).toISOString(),
    checks: requiredCertificationChecks("whatsapp").map(name => ({ name, status: "passed", observedAt: at, evidence: { drill: name } })),
  });
  await allowFixtureRate();
  await proposeNotificationTemplate(db, candidate, { name: "fixture_cert", language: "en", version: 1, purpose, category: "marketing",
    eventTypes: ["item_match"], variables: [{ field: "count", maxLength: 3, sensitivity: "public" }], quickReplies: [] });
  const refresh = (time: string) => saveNotificationTemplateSnapshot(db, candidate, [{ name: "fixture_cert", language: "en", version: 1,
    status: "approved", category: "marketing", bodyVariableCount: 1, quickReplyIndices: [] }], time);
  await refresh(at);
  assert.equal(await alerts.available(candidate, phone), true);
  await refresh(later(-1));
  await db.execute("UPDATE neo_notification_windows SET route_id=$1,route_binding=$2 WHERE participant_id=$3",
    [candidate.routeId, notificationRouteBinding(candidate), buyer]);
  await consent();
  await turnOn(await request());
  await matchAll();
  const reference = await item();
  await db.execute("INSERT INTO personal_item_links(alias,tenant_id,reference) VALUES ($1,'neo',$2)", [randomUUID().replaceAll("-", ""), reference]);
  const { isApprovedPublication } = await import("../src/commerce/publication-approval");
  const directory = createDomainQueueDirectory(itemMatchingQueue(isApprovedPublication, alerts.matching));
  await runDurableWorkerOnce(db, { inbox: () => assert.fail(), outbox: async job => { await dispatchDomainOutbox(db, directory, job); } },
    { workerId: randomUUID(), now, clock });
  assert.equal((await intents()).length, 1);
  await revokeProviderCertification(db, { actor, certificationRunId: certification.id, reason: "Fixture revoked after matching" });
  runtime = { ...alerts.runtime, clock };
  assert.equal((await tick(true))?.status, "completed");
  assert.equal(checks, 1);
  assert.ok(await db.queryOne("SELECT 1 FROM neo_notification_deliveries WHERE reason_code='budget_unavailable'"));
  assert.deepEqual(await db.query("SELECT id FROM neo_notification_attempts"), []);
});

test("the buyer's tap records no consent while the older search being replaced is mid-send", async () => {
  const target = await request();
  const saved = await legacy();
  await queuedLegacy(saved.id);
  const review = await openDemandReview(db, buyer, { tenantId: "neo", routeBinding: binding, action: "alerts",
    requestId: target.id, expectedVersion: target.version, choice: { frequency: "each_match", replaceSavedIntentId: saved.id } });
  const result = await approveDemandAlert(db, buyer, review.id, binding, { available: true, grantConsent: true });
  assert.equal(result.status, "send_in_progress");
  assert.equal(await getNotificationPermission(db, buyer, "purpose", purpose), undefined);
});

/** One recipient, one payer and a capped approval, ready to dispatch through the real queue. */
async function budgetedAlerts(name: string, capMinor = 14) {
  const { composeItemAlerts } = await import("../src/entry/item-alerts");
  const { itemAlertBudgetPermission, recordItemAlertBudget, revokeItemAlertBudget } = await import("../src/entry/item-alert-budget");
  const { notificationQueue } = await import("../src/shared/notifications/dispatch");
  const { isApprovedPublication } = await import("../src/commerce/publication-approval");
  const { createNeoWorkspace } = await import("../src/neo-core/workspaces");
  const site = { tenantId: "neo", origin: "https://localhost" };
  const env = { APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: true, STAGING_ALLOWED_RECIPIENT_PHONES: [phone],
    CLOSED_BETA_PHONE_NUMBERS: [phone] } as import("../src/shared/env").RuntimeEnv;
  let fail = false, refuse = false;
  const providers = new Map([[alertRoute.routeId, { ...mockWhatsAppProvider, sendMessage(message: WhatsAppOutboundMessage) {
    if (fail) throw new AmbiguousProviderError("timed out after accepting");
    if (refuse) throw new ProviderResponseError("rejected", {}, 400);
    messages.push(message);
    return { providerMessageId: "wamid.budget" + messages.length, rawPayload: {} };
  } }]]);
  const payer = (await createNeoWorkspace(db, { actorUserId: owner, name: "Alert payer", environment: "test" })).id;
  const budget = { reference: "fixture-approval", approvedByUserId: owner, routeBinding: notificationRouteBinding(alertRoute), payerWorkspaceId: payer, environment: "test" as const, routeId: alertRoute.routeId,
    recipients: [phone], categories: ["marketing" as const], period: "month" as const, capMinor,
    // The approval is judged by the real clock, which this suite runs a day behind.
    effectiveAt: new Date(Date.now() - 60000).toISOString(), expiresAt: new Date(Date.now() + 3 * 86400000).toISOString() };
  for (const bad of [{ capMinor: 0 }, { capMinor: 1.5 }, { recipients: [] }, { categories: [] }, { expiresAt: budget.effectiveAt }, { reference: "" }]) {
    assert.throws(() => itemAlertBudgetPermission({ ...budget, ...bad }));
  }
  const permission = itemAlertBudgetPermission(budget);
  const alerts = composeItemAlerts(db, env, site, new Map([[alertRoute.routeId, alertRoute]]), providers, new Map(), permission)!;
  messages.length = 0;
  await proposeNotificationTemplate(db, alertRoute, { name, language: "en", version: 1, purpose, category: "marketing",
    eventTypes: ["item_match"], variables: [{ field: "count", maxLength: 3, sensitivity: "public" }], quickReplies: [] });
  await saveNotificationTemplateSnapshot(db, alertRoute, [{ name, language: "en", version: 1,
    status: "approved", category: "marketing", bodyVariableCount: 1, quickReplyIndices: [] }], new Date().toISOString());
  await allowFixtureRate();
  assert.equal(await alerts.available(alertRoute, phone), false, "no recorded budget");
  assert.equal(await recordItemAlertBudget(db, budget), true);
  assert.equal(await recordItemAlertBudget(db, budget), false);
  assert.equal(await alerts.available(alertRoute, phone), true);
  const holds = () => db.query<{ workspace: string; amount: string; settled: boolean; reason: string | null }>(
    `SELECT workspace_id AS workspace, reserved_ngn_minor::float8::text AS amount, settled_at IS NOT NULL AS settled,
       release_reason AS reason FROM neo_cost_reservations WHERE workspace_id=$1 ORDER BY reserved_at`, [payer]);
  assert.equal((await holds()).length, 0, "asking holds nothing");
  // Dispatch runs on the suite's clock, so the template check must be dated on it.
  await saveNotificationTemplateSnapshot(db, alertRoute, [{ name, language: "en", version: 1,
    status: "approved", category: "marketing", bodyVariableCount: 1, quickReplyIndices: [] }], later(-1));
  await db.execute("UPDATE neo_notification_windows SET route_id=$1,route_binding=$2 WHERE participant_id=$3",
    [alertRoute.routeId, notificationRouteBinding(alertRoute), buyer]);
  const worker = (stillAuthorised?: () => boolean) => {
    const queues = createDomainQueueDirectory(itemMatchingQueue(isApprovedPublication, alerts.matching),
      notificationQueue({ ...alerts.runtime, clock, ...(stillAuthorised && { stillAuthorised }) }));
    return runDurableWorkerOnce(db, { notificationsEnabled: alerts.scope, inbox: () => assert.fail("unexpected inbox"),
      outbox: async job => { await dispatchDomainOutbox(db, queues, job); } }, { workerId: randomUUID(), now, clock }).then(r => r.outbox);
  };
  await consent();
  await turnOn(await request());
  for (let i = 0; i < 2; i++) assert.equal((await worker())?.commandType, "match_demand");
  const publish = async () => {
    const reference = await item();
    await db.execute("INSERT INTO personal_item_links(alias,tenant_id,reference) VALUES ($1,'neo',$2)", [randomUUID().replaceAll("-", ""), reference]);
    assert.equal((await worker())?.status, "completed");
  };

  // The template is now dated on the suite's clock, so ask the budget itself from here on.
  const fits = () => db.transaction(tx => permission.allowsCost(tx, phone, 7));

  return { permission, alerts, payer, budget, holds, fits, worker, publish, itemAlertBudgetPermission, revokeItemAlertBudget, recordItemAlertBudget,
    fail: (value: boolean) => { fail = value; }, refuse: (value: boolean) => { refuse = value; } };
}

test("item alerts spend only inside a recorded budget, and every hold ends as a charge, a release or an open question", async () => {
  const { alerts, payer, budget, holds, fits, worker, publish, itemAlertBudgetPermission, revokeItemAlertBudget, recordItemAlertBudget,
    fail, refuse } = await budgetedAlerts("fixture_budget");
  // Never sent: the hold is returned, so it cannot starve a later send.
  await publish();
  await worker(() => false);
  assert.equal(messages.length, 0);
  assert.deepEqual(await holds(), [{ workspace: payer, amount: "7", settled: true, reason: "not_sent" }]);
  assert.equal((await worker())?.status, "completed");
  assert.equal(messages.length, 1);
  assert.equal((await holds())[1]!.settled, false, "accepted is not yet charged");
  await receipt(db, messages[0]!, { reference: "wamid.budget1" });
  await receipt(db, messages[0]!, { reference: "wamid.budget1" });
  assert.equal((await holds())[1]!.settled, true);
  const charged = await db.query<{ total: string }>("SELECT sum(ngn_minor)::float8::text AS total FROM neo_current_cost_events WHERE workspace_id=$1", [payer]);
  assert.equal(charged[0]!.total, "7");

  // A refused send costs nothing and returns its hold.
  refuse(true);
  await publish();
  await worker();
  refuse(false);
  assert.equal((await holds()).filter(hold => !hold.settled).length, 0);
  assert.equal(await fits(), true);

  // An unknown outcome keeps its money held, and counts against the cap.
  fail(true);
  await publish();
  await worker();
  fail(false);
  assert.equal((await holds()).filter(hold => !hold.settled).length, 1);
  assert.equal(await fits(), false, "7 charged + 7 unknown leaves nothing of 14");
  await publish();
  await worker();
  assert.equal(messages.length, 1);
  assert.equal((await holds()).length, 4);

  // Only the existing billing decision frees an unresolved hold; the evidence stays.
  const open = (await db.queryOne<{ operation: string; attempt: string }>(
    "SELECT source_operation_id AS operation, attempt_id AS attempt FROM neo_cost_reservations WHERE settled_at IS NULL"))!;
  const { releaseOperatingReservation } = await import("../src/shared/costs/budgets");
  assert.equal(await releaseOperatingReservation(db, { workspaceId: payer, environment: "test", actorUserId: owner,
    sourceOperationId: open.operation, attemptId: open.attempt, category: "marketing", reason: "provider_confirmed" }), true);
  assert.equal(await fits(), true);

  assert.equal(await revokeItemAlertBudget(db, budget, owner), true);
  assert.equal(await recordItemAlertBudget(db, budget), false);
  assert.equal(await fits(), false);
});

test("concurrent sends cannot share the last kobo, and nothing outside the approval is held", async () => {
  const { itemAlertBudgetPermission, recordItemAlertBudget, revokeItemAlertBudget } = await import("../src/entry/item-alert-budget");
  const { createNeoWorkspace } = await import("../src/neo-core/workspaces");
  const payer = (await createNeoWorkspace(db, { actorUserId: owner, name: "Small payer", environment: "test" })).id;
  const budget = { reference: "fixture-approval", approvedByUserId: owner, routeBinding: notificationRouteBinding(alertRoute), payerWorkspaceId: payer, environment: "test" as const, routeId: alertRoute.routeId,
    recipients: [phone], categories: ["marketing" as const], period: "day" as const, capMinor: 7,
    effectiveAt: new Date(Date.now() - 60000).toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString() };
  const permission = itemAlertBudgetPermission(budget);
  const send = (patch: Record<string, unknown> = {}, to = permission, recipient = phone) => db.transaction(tx => to.reserve!(tx, recipient, {
    deliveryId: randomUUID(), attemptId: randomUUID(), category: "marketing", estimatedMinor: 7, provider: "meta",
    routeId: alertRoute.routeId, routeBinding: notificationRouteBinding(alertRoute), environment: "test", at: new Date().toISOString(),
    intents: [{ participantId: buyer }] as never, ...patch,
  }));
  assert.equal(await send(), false, "no limit is not permission");
  await recordItemAlertBudget(db, budget);
  for (const patch of [{ category: "service" }, { category: "utility" }, { estimatedMinor: null }, { estimatedMinor: 8 },
    { routeId: "other" }, { routeBinding: "other" }, { environment: "staging" }, { provider: "other" }]) assert.equal(await send(patch), false, JSON.stringify(patch));
  assert.equal(await send({}, permission, "+2348095920001"), false);
  assert.equal(await send({}, itemAlertBudgetPermission({ ...budget, capMinor: 700 })), false, "config and record disagree");
  assert.equal(await send({}, itemAlertBudgetPermission({ ...budget, expiresAt: new Date(Date.now() + 7200000).toISOString() })), false);
  const other = connect();
  try {
    const both = await Promise.all([db, other].map(connection => connection.transaction(tx => permission.reserve!(tx, phone, {
      deliveryId: randomUUID(), attemptId: randomUUID(), category: "marketing", estimatedMinor: 7, provider: "meta",
      routeId: alertRoute.routeId, routeBinding: notificationRouteBinding(alertRoute), environment: "test", at: new Date().toISOString(), intents: [{ participantId: buyer }] as never,
    }))));
    assert.deepEqual(both.sort(), [false, true]);
  } finally { await other.close(); }
  await revokeItemAlertBudget(db, budget, owner);
  assert.equal(await send({ estimatedMinor: 0 }), false, "revocation stops free sends too");
});

test("an approval is a billing manager's audited decision, and altered settings cannot reuse it", async () => {
  const { itemAlertBudgetPermission, recordItemAlertBudget, revokeItemAlertBudget } = await import("../src/entry/item-alert-budget");
  const { composeItemAlerts } = await import("../src/entry/item-alerts");
  const { createNeoWorkspace } = await import("../src/neo-core/workspaces");
  const payer = (await createNeoWorkspace(db, { actorUserId: owner, name: "Audited payer", environment: "test" })).id;
  const budget = { reference: "approval-42", approvedByUserId: owner, routeBinding: notificationRouteBinding(alertRoute),
    payerWorkspaceId: payer, environment: "test" as const, routeId: alertRoute.routeId, recipients: [phone],
    categories: ["marketing" as const], period: "day" as const, capMinor: 70,
    effectiveAt: new Date(Date.now() - 60000).toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString() };
  const fits = (patch: Partial<typeof budget> = {}) => db.transaction(tx =>
    itemAlertBudgetPermission({ ...budget, ...patch }).allowsCost(tx, patch.recipients?.[0] ?? phone, 7));
  const limits = () => db.query<{ id: string }>("SELECT id FROM neo_cost_budget_limits WHERE workspace_id=$1", [payer]);

  await assert.rejects(recordItemAlertBudget(db, { ...budget, approvedByUserId: buyer }), "not a member of the payer");
  await assert.rejects(recordItemAlertBudget(db, { ...budget, environment: "staging" }), "workspace is a test workspace");
  await assert.rejects(recordItemAlertBudget(db, { ...budget, recipients: ["+2348095929999"] }), "no such customer");
  assert.throws(() => itemAlertBudgetPermission({ ...budget, reference: "call +234 809 592 0002" }));
  assert.equal((await limits()).length, 0);
  assert.equal(await recordItemAlertBudget(db, budget), true);
  assert.equal(await fits(), true);
  for (const patch of [{ reference: "approval-43" }, { approvedByUserId: buyer }, { routeId: "other" }, { routeBinding: "other" },
    { recipients: [phone, "+2348095920001"] }, { recipients: ["+2348095920001"] }, { categories: ["marketing" as const, "service" as never] }]) {
    assert.equal(await fits(patch), false, JSON.stringify(patch));
  }
  assert.equal(composeItemAlerts(db, { APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: true, STAGING_ALLOWED_RECIPIENT_PHONES: [phone],
    CLOSED_BETA_PHONE_NUMBERS: [phone] } as import("../src/shared/env").RuntimeEnv, { tenantId: "neo", origin: "https://localhost" },
    new Map([[alertRoute.routeId, alertRoute]]), new Map([[alertRoute.routeId, mockWhatsAppProvider]]), new Map(),
    itemAlertBudgetPermission({ ...budget, routeBinding: "other" })), undefined, "the route changed since approval");

  const audit = await db.query<{ actor: string; action: string; snapshot: string }>(`SELECT a.actor_id AS actor, a.action,
    a.after_snapshot AS snapshot FROM audit_logs a JOIN neo_cost_budget_limits l ON l.id::text=a.entity_id WHERE l.workspace_id=$1`, [payer]);
  assert.deepEqual(audit.map(row => [row.actor, row.action]), [[owner, "item_alert_budget.recorded"]]);
  assert.ok(!audit[0]!.snapshot.includes(phone.slice(1)) && !audit[0]!.snapshot.includes(buyer), "no recipient is written down");

  await assert.rejects(revokeItemAlertBudget(db, budget, buyer));
  assert.equal(await fits(), true);
  assert.equal(await revokeItemAlertBudget(db, budget, owner), true);
  assert.equal(await fits(), false);
  assert.equal((await db.query("SELECT 1 FROM audit_logs WHERE action='item_alert_budget.revoked' AND actor_id=$1", [owner])).length > 0, true);
  // A limit row written around the audited path approves nothing.
  await db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,capability,budget_category,provider,period,
    effective_at,expires_at,hard_ngn_minor) VALUES ($1,$2,'test','notifications','item_match_alerts','meta','day',$3,$4,70)`,
  [randomUUID(), payer, new Date().toISOString(), budget.expiresAt]);
  assert.equal(await fits(), false);
});

test("emergency stop acts only on the exact live approval, and says so only when it did", async () => {
  const { itemAlertBudgetPermission, recordItemAlertBudget, revokeItemAlertBudget } = await import("../src/entry/item-alert-budget");
  const { createNeoWorkspace } = await import("../src/neo-core/workspaces");
  const manager = (await createUser(db, { phoneNumber: "+2348095920003", roles: ["buyer"] })).id;
  // Each case has its own payer, because a zero limit in one period also blocks the payer's other period.
  const payerWithManager = async () => {
    const id = (await createNeoWorkspace(db, { actorUserId: owner, name: "Stop payer", environment: "test" })).id;
    const role = (await db.queryOne<{ id: string }>("SELECT id FROM neo_workspace_roles WHERE workspace_id=$1 AND key='administrator'", [id]))!.id;
    const member = randomUUID(), joined = new Date().toISOString();
    await db.execute(`INSERT INTO neo_workspace_members (id,workspace_id,user_id,role_id,status,invited_by_user_id,joined_at,updated_at)
      VALUES ($1,$2,$3,$4,'active',NULL,$5,$5)`, [member, id, manager, role, joined]);
    await db.execute("INSERT INTO neo_workspace_member_scopes (member_id,scope_type,scope_ref) VALUES ($1,'workspace',$2)", [member, id]);
    return id;
  };
  let payer = await payerWithManager();
  const start = Date.now() - 120000;
  const day = { reference: "stop-day", approvedByUserId: owner, routeBinding: notificationRouteBinding(alertRoute),
    payerWorkspaceId: payer, environment: "test" as const, routeId: alertRoute.routeId, recipients: [phone],
    categories: ["marketing" as const], period: "day" as "day" | "month", capMinor: 70,
    effectiveAt: new Date(start).toISOString(), expiresAt: new Date(start + 3600000).toISOString() };
  const month = { ...day, reference: "stop-month", period: "month" as const };
  const fits = (budget: typeof day) => db.transaction(tx => itemAlertBudgetPermission(budget).allowsCost(tx, phone, 7));
  const limits = (id = day.payerWorkspaceId) => db.query("SELECT period, hard_ngn_minor::float8 AS cap, effective_at FROM neo_cost_budget_limits WHERE workspace_id=$1 ORDER BY period, effective_at", [id]);
  await recordItemAlertBudget(db, day);
  await recordItemAlertBudget(db, month);
  await assert.rejects(recordItemAlertBudget(db, { ...month, reference: "stop-day" }), "one reference names one approval");
  const before = await limits();
  const monthRows = before.filter(row => (row as { period: string }).period === "month");

  for (const wrong of [{ ...day, period: "month" as const }, { ...month, period: "day" as const }, { ...day, reference: "never-recorded" },
    { ...day, capMinor: 71 }, { ...day, expiresAt: new Date(start + 7200000).toISOString() }]) {
    assert.equal(await revokeItemAlertBudget(db, wrong, manager), false, JSON.stringify(wrong));
  }
  assert.deepEqual(await limits(), before, "nothing was changed");
  assert.equal(await fits(day), true);
  assert.equal(await revokeItemAlertBudget(db, day, manager), true, "another billing manager can stop it");
  assert.equal(await fits(day), false);
  assert.deepEqual((await limits()).filter(row => (row as { period: string }).period === "month"), monthRows, "the other period's rows are untouched");
  assert.equal(await revokeItemAlertBudget(db, day, owner), false, "already replaced by the stop");

  // A newer approval replaces the old one: stopping the old must not take the new one with it.
  payer = await payerWithManager();
  const old = { ...month, payerWorkspaceId: payer };
  const newer = { ...old, reference: "stop-month-2", effectiveAt: new Date(start + 1000).toISOString() };
  await recordItemAlertBudget(db, old);
  await recordItemAlertBudget(db, newer);
  assert.equal(await revokeItemAlertBudget(db, old, owner), false);
  assert.equal(await fits(newer), true);
  assert.equal(await revokeItemAlertBudget(db, newer, owner), true);
  assert.equal(await fits(newer), false);

  payer = await payerWithManager();
  const ended = { ...day, payerWorkspaceId: payer, reference: "stop-ended", expiresAt: new Date(start + 3000).toISOString() };
  await recordItemAlertBudget(db, ended);
  const settled = await limits(payer);
  assert.equal(await revokeItemAlertBudget(db, ended, owner), false, "an expired approval has nothing to stop");
  assert.deepEqual(await limits(payer), settled);
  assert.equal(settled.length, 1);
});

test("erasing a recipient never returns spending capacity, and the retained money rows name nobody", async () => {
  const { eraseParticipantNotifications } = await import("../src/shared/notifications/store");
  const { releaseOperatingReservation } = await import("../src/shared/costs/budgets");
  const { budget, payer, holds, fits, worker, publish, fail, itemAlertBudgetPermission, recordItemAlertBudget, revokeItemAlertBudget } = await budgetedAlerts("fixture_erasure", 21);
  await publish();
  await worker();
  await receipt(db, messages[0]!, { reference: "wamid.budget1" });
  await publish();
  await worker();
  fail(true);
  await publish();
  await worker();
  fail(false);
  assert.deepEqual((await holds()).map(hold => hold.settled), [true, false, false], "one charged, one accepted, one unknown");
  assert.equal(await fits(), false, "at the cap");

  const sends = (await db.query<{ id: string }>("SELECT id FROM neo_notification_deliveries WHERE participant_id=$1", [buyer])).map(row => row.id);
  assert.equal(sends.length, 3);
  await eraseParticipantNotifications(db, buyer, new Date().toISOString());
  await db.execute("UPDATE users SET identity_state='erased' WHERE id=$1", [buyer]);

  assert.equal(await fits(), false, "erasure is not a refund");
  const retained = await db.query<Record<string, unknown>>(
    `SELECT to_jsonb(r) AS hold FROM neo_cost_reservations r WHERE workspace_id=$1
     UNION ALL SELECT to_jsonb(e) FROM neo_cost_events e WHERE workspace_id=$1`, [payer]);
  assert.equal((await holds()).length, 3);
  // Its receipt can no longer be matched to anything, so an accepted send stays held like an unknown one.
  await receipt(db, messages[1]!, { reference: "wamid.budget2" });
  assert.equal((await holds()).filter(hold => !hold.settled).length, 2);
  assert.ok(retained.length >= 3);
  for (const { hold } of retained as { hold: Record<string, unknown> }[]) {
    assert.deepEqual([hold.participant_id, hold.task_id, hold.correlation_id, hold.conversation_id], [null, null, null, hold.conversation_id === undefined ? undefined : null]);
  }
  const text = JSON.stringify(retained);
  assert.ok(!text.includes(buyer) && !text.includes(phone.slice(1)), "no identity survives");
  assert.equal(await db.queryOne("SELECT 1 FROM neo_notification_deliveries WHERE participant_id=$1", [buyer]), undefined);

  // Outside the money rows, no record anywhere still carries those send ids.
  const tables = await db.query<{ name: string }>(`SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema=current_schema() AND table_type='BASE TABLE' AND table_name NOT LIKE 'neo_cost_%'`);
  const linked: string[] = [];
  for (const { name } of tables) {
    if (await db.queryOne(`SELECT 1 FROM "${name}" t WHERE to_jsonb(t)::text LIKE ANY($1::text[])`,
      [sends.map(id => "%" + id + "%")])) linked.push(name);
  }
  assert.deepEqual(linked, []);

  assert.equal(await revokeItemAlertBudget(db, budget, owner), true, "the stop does not need the recipient");
  // Someone else can be approved, but what was spent and held for the erased person still fills the cap.
  const other = "+2348095920001";
  const next = { ...budget, reference: "fixture-after-erasure", recipients: [other], effectiveAt: new Date(Date.now() + 5).toISOString() };
  assert.equal(await recordItemAlertBudget(db, next), true);
  const room = (amount: number) => db.transaction(tx => itemAlertBudgetPermission(next).allowsCost(tx, other, amount));
  assert.equal(await room(1), false, "erasure is not a refund");
  const open = await db.query<{ operation: string; attempt: string }>(`SELECT source_operation_id AS operation,
    attempt_id AS attempt FROM neo_cost_reservations WHERE workspace_id=$1 AND settled_at IS NULL`, [payer]);
  for (const hold of open) {
    assert.equal(await releaseOperatingReservation(db, { workspaceId: payer, environment: "test", actorUserId: owner,
      sourceOperationId: hold.operation, attemptId: hold.attempt, category: "marketing", reason: "recipient_erased" }), true);
  }
  assert.equal(await room(14), true);
  assert.equal(await room(15), false, "the delivered 7 still counts");
});
