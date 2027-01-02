import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { reserveOperatingCost } from "../src/shared/costs/budgets";
import { lockCostScope, repriceCost } from "../src/shared/costs/events";
import { recordWhatsAppCost } from "../src/shared/costs/metering";
import { createNeoTask } from "../src/neo-core/tasks";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { AmbiguousProviderError, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { createMetaWhatsAppProvider, type MetaWhatsAppStatusReceipt } from "../src/shared/whatsapp-provider";
import type { NotificationIntent } from "../src/shared/notifications/contract";
import {
  dispatchNotification, NotificationRejectedError, recordNotificationQueueFailure, type NotificationAdapter, type NotificationRuntime,
} from "../src/shared/notifications/dispatch";
import { notificationRouteBinding, setNotificationPreferences, setNotificationPurposeConsent } from "../src/shared/notifications/preferences";
import { getNotificationActivity, publishNotificationIntent } from "../src/shared/notifications/store";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../src/shared/notifications/templates";
import { receiveVerifiedNotificationStatuses } from "../src/shared/notifications/whatsapp";

const start = "2026-12-22T11:30:00.000Z";
const shift = (now: string, ms: number) => new Date(Date.parse(now) + ms).toISOString();
const phone = "+2348019600031";
const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-test", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
const routes = createChannelRouteDirectory(route);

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
  let now = start;
  let sends = 0;
  let attemptId = "";
  let send: () => Promise<{ providerReference: string }> = async () => ({ providerReference: `wamid.${randomUUID()}` });
  const adapter: NotificationAdapter = {
    prepare(input) {
      return { content: { body: "A Neo task update is ready.", parameters: [] },
        async send() { sends += 1; attemptId = input.attemptId; return await send(); } };
    },
  };
  const runtime: NotificationRuntime = {
    enabled: true, environment: "test", routes: new Map([[route.routeId, route]]),
    adapters: new Map([[route.routeId, adapter]]), clock: () => now,
  };
  const tick = () => runDurableWorkerOnce(db, {
    inbox: () => ({}), notificationsEnabled: true,
    outbox: (command) => dispatchNotification(db, command, runtime),
    afterOutboxFailure: (command) => recordNotificationQueueFailure(db, command, now),
  }, { workerId: "cost-fixture", now, clock: () => now });
  const publish = (patch: Partial<NotificationIntent> = {}) => publishNotificationIntent(db, {
    version: 1, participantId, routeId: route.routeId, eventType: "task_progress", data: { phase: "completed", count: 1 },
    purpose: "task_updates", priority: "normal", delivery: { mode: "immediate" }, expiresAt: shift(start, 30 * 86_400_000),
    deduplicationKey: randomUUID(), correlationId: "cost-correlation", sensitivity: "public", language: "en",
    cost: { estimatedMinor: 0, currency: "NGN" }, ...patch,
  } as NotificationIntent, now);
  const allow = (purpose: NotificationIntent["purpose"] = "task_updates") => setNotificationPurposeConsent(db, participantId, purpose, true);
  // A verified inbound message opens the free-form window.
  const openWindow = () => db.execute(
    `INSERT INTO neo_notification_windows (participant_id, route_id, route_binding, last_inbound_at) VALUES ($1,$2,$3,$4)`,
    [participantId, route.routeId, notificationRouteBinding(route), now],
  );
  const template = async (category: "utility" | "marketing" = "utility", purpose: NotificationIntent["purpose"] = "task_updates") => {
    const definition = { name: `neo_${category}`, language: "en", version: 1, purpose, category,
      eventTypes: ["task_progress" as const], variables: [{ field: "count" as const, maxLength: 6, sensitivity: "public" as const }],
      quickReplies: [{ index: 0, choiceKey: "stop" as const }] };
    await proposeNotificationTemplate(db, route, definition);
    await saveNotificationTemplateSnapshot(db, route, [{ name: definition.name, language: "en", version: 1, category,
      status: "approved", bodyVariableCount: 1, quickReplyIndices: [0] }], now);
  };
  const rate = (category: string, minorPerUnit: string, free = "0") => db.execute(
    `INSERT INTO neo_cost_rates (id, provider, product, model, operation, market, category, unit, currency, effective_at,
       tiers, monthly_free_units, source_url, verified_on, confidence)
     VALUES ($1,'meta','whatsapp','','send','NG',$2,'message','NGN','2026-10-01',$3::jsonb,$4,
       'https://pricing.example.test/rates','2026-10-01','verified')`,
    [`test-${category}`, category, JSON.stringify([{ from: "0", minorPerUnit }]), free],
  );
  const receipt = (status: MetaWhatsAppStatusReceipt["status"], reference: string, id = attemptId) =>
    receiveVerifiedNotificationStatuses(db, [{
      address: { businessAccountId: route.accountId, phoneNumberId: route.addressId }, recipient: phone.slice(1),
      callbackData: `neo-notification:${id}`, status, providerReference: reference,
    }], routes, "test", now, undefined, runtime.whatsappAccountTimeZone);
  const lines = () => db.query<{
    attempt_id: string; category: string; market: string; provider: string; state: string; outcome: string; revision: number;
    amount: number | null; free: number | null; retry: boolean; participant_id: string; workspace_id: string | null;
    task_id: string | null; capability: string; correlation_id: string; unit: string;
  }>(`SELECT attempt_id,category,market,provider,state,outcome,revision,amount_minor::float8 AS amount,free_quantity::float8 AS free,
       retry,participant_id,workspace_id,task_id,capability,correlation_id,unit FROM neo_current_cost_events ORDER BY recorded_at`);
  const line = async () => {
    const found = await lines();
    assert.equal(found.length, 1);
    return found[0];
  };
  const delivery = async (id: string) => (await getNotificationActivity(db, participantId, id))?.state;
  return {
    db, actor, participantId, runtime, tick, publish, allow, openWindow, template, rate, receipt, lines, line, delivery,
    get sends() { return sends; }, get attemptId() { return attemptId; },
    setNow(value: string) { now = value; }, setSend(value: typeof send) { send = value; },
  };
}

const sent = (reference: string) => async () => ({ providerReference: reference });

test("a utility template is pending until delivery, then priced once on the same line", () => withDb(async (f) => {
  await f.allow();
  await f.template();
  await f.rate("utility", "25");
  await f.rate("marketing", "90");
  f.setSend(sent("wamid.utility"));
  await f.publish();
  await f.tick();
  assert.deepEqual(await f.line(), {
    attempt_id: f.attemptId, category: "utility", market: "NG", provider: "meta", state: "pending", outcome: "success",
    revision: 0, amount: null, free: null, retry: false, participant_id: f.participantId, workspace_id: null, task_id: null,
    capability: "notifications", correlation_id: "cost-correlation", unit: "message",
  });
  await f.receipt("delivered", "wamid.utility");
  await f.receipt("read", "wamid.utility");
  await f.receipt("delivered", "wamid.utility");
  const delivered = await f.line();
  assert.deepEqual([delivered.state, delivered.amount, delivered.revision], ["actual", 25, 1]);
  const stored = JSON.stringify(await f.db.query("SELECT * FROM neo_cost_events"));
  assert.ok(!stored.includes(phone.slice(1)) && !stored.includes("task update"));
}));

test("a marketing template uses the marketing rate and a failed delivery is not charged", () => withDb(async (f) => {
  await f.allow("price_drop_alerts");
  await f.template("marketing", "price_drop_alerts");
  await f.rate("utility", "25");
  await f.rate("marketing", "90");
  f.setSend(sent("wamid.first"));
  await f.publish({ purpose: "price_drop_alerts" });
  await f.tick();
  await f.receipt("delivered", "wamid.first");
  assert.equal((await f.line()).amount, 90);
  f.setSend(sent("wamid.second"));
  await f.publish({ purpose: "price_drop_alerts" });
  await f.tick();
  await f.receipt("failed", "wamid.second");
  const lines = await f.lines();
  assert.equal(lines.length, 2);
  const failed = lines.find((item) => item.attempt_id === f.attemptId)!;
  assert.deepEqual([failed.category, failed.amount, failed.outcome], ["marketing", 0, "failure"]);
}));

test("a delivery report after a failure report leaves a gap instead of claiming the line is free", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  f.setSend(sent("wamid.flip"));
  await f.publish();
  await f.tick();
  await f.receipt("failed", "wamid.flip");
  await f.receipt("delivered", "wamid.flip");
  await f.line();
  assert.ok(await f.db.queryOne("SELECT 1 FROM audit_logs WHERE action='notification.cost_unrecorded' AND entity_id=$1", [f.attemptId]));
}));

test("a delivered service message is held until Meta says how it was priced", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  // Neo's own count cannot see ordinary replies, so the allowance on the rate proves nothing about this message.
  await f.rate("service", "7", "1000");
  f.runtime.whatsappAccountTimeZone = "Africa/Lagos";
  f.setSend(sent("wamid.service"));
  await f.publish();
  await f.tick();
  await f.receipt("delivered", "wamid.service");
  await f.receipt("read", "wamid.service");
  const line = await f.line();
  assert.deepEqual([line.category, line.state, line.outcome, line.amount, line.free], ["service", "pending", "success", null, null]);
}));

test("delivery alone never settles a held service budget, and a failure releases it at zero", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  await f.rate("service", "7", "1000");
  f.runtime.whatsappAccountTimeZone = "Africa/Lagos";
  const payer = (await createNeoWorkspace(f.db, { actorUserId: f.participantId, name: "Payer", environment: "test" })).id;
  await f.db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,period,effective_at,hard_ngn_minor)
    VALUES ($1,$2,'test','month','2026-12-01',100)`, [randomUUID(), payer]);
  const hold = (reference: string) => async () => {
    const { deliveryId } = (await f.db.queryOne<{ deliveryId: string }>(
      'SELECT delivery_id AS "deliveryId" FROM neo_notification_attempts WHERE id=$1', [f.attemptId]))!;
    assert.equal((await reserveOperatingCost(f.db, { workspaceId: payer, environment: "test", sourceOperationId: deliveryId,
      attemptId: f.attemptId, category: "service", capability: "notifications", provider: "meta",
      occurredAt: new Date(start), estimateNgnMinor: "7" })).kind, "reserved");
    return { providerReference: reference };
  };
  const open = async () => Number((await f.db.queryOne<{ count: string }>(
    "SELECT count(*) AS count FROM neo_cost_reservations WHERE settled_at IS NULL"))!.count);
  f.setSend(hold("wamid.held"));
  await f.publish();
  await f.tick();
  await f.receipt("delivered", "wamid.held");
  assert.equal(await open(), 1);
  f.setSend(hold("wamid.refused"));
  await f.publish();
  await f.tick();
  await f.receipt("failed", "wamid.refused");
  assert.equal(await open(), 1);
  const released = (await f.lines()).find((item) => item.attempt_id === f.attemptId)!;
  assert.deepEqual([released.outcome, released.amount], ["failure", 0]);
}));

test("a billed message is priced past the free allowance, a non-billable one stays free", () => withDb(async (f) => {
  await f.rate("service", "7", "1000");
  const message = (attemptId: string) => ({ environment: "test" as const, disposition: "overhead" as const, provider: "meta",
    market: "NG", category: "service" as const, sourceOperationId: "billed", attemptId, volumeAccount: "test-number",
    accountTimeZone: "Africa/Lagos", occurredAt: new Date(start), outcome: "success" as const });
  await recordWhatsAppCost(f.db, { ...message("later"), billing: "unknown" });
  for (const attemptId of ["first", "later"]) {
    const billed = await recordWhatsAppCost(f.db, { ...message(attemptId), billing: "billable" });
    assert.deepEqual([billed.state, Number(billed.amount_minor), Number(billed.free_quantity)], ["actual", 7, 0], attemptId);
  }
  const free = await recordWhatsAppCost(f.db, { ...message("free"), billing: "free" });
  assert.deepEqual([free.state, Number(free.amount_minor)], ["actual", 0]);
  // A quantity correction that says the message was billed must not hand the allowance back.
  const repriced = await repriceCost(f.db, { ...message("later"), billed: true, product: "whatsapp", operation: "send", unit: "message",
    capability: "notifications", quantity: "1", evidence: "actual" }, "1");
  assert.equal(Number(repriced!.amountMinor), 7);
}));

test("a delivered message without a rate is missing, never free", () => withDb(async (f) => {
  await f.allow();
  await f.template();
  f.setSend(sent("wamid.unpriced"));
  await f.publish();
  await f.tick();
  await f.receipt("delivered", "wamid.unpriced");
  const line = await f.line();
  assert.deepEqual([line.state, line.amount], ["missing", null]);
}));

test("a rejected send and its retry are two lines", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  f.setSend(async () => { throw new NotificationRejectedError("provider_rejected", true); });
  await f.publish();
  await f.tick();
  const rejected = await f.line();
  assert.deepEqual([rejected.outcome, rejected.amount, rejected.retry], ["failure", 0, false]);
  f.setNow(shift(start, 60 * 60_000));
  f.setSend(sent("wamid.retry"));
  await f.tick();
  assert.equal(f.sends, 2);
  const lines = await f.lines();
  assert.equal(lines.length, 2);
  const retry = lines.find((item) => item.attempt_id === f.attemptId)!;
  assert.deepEqual([retry.outcome, retry.state, retry.retry], ["success", "pending", true]);
  f.runtime.whatsappAccountTimeZone = "Africa/Lagos";
  await f.receipt("delivered", "wamid.retry");
  const settled = (await f.lines()).find((item) => item.attempt_id === f.attemptId)!;
  assert.deepEqual([settled.state, settled.revision, settled.retry], ["pending", 0, true]);
}));

test("an unknown outcome is recorded unknown and a later receipt settles the same line", () => withDb(async (f) => {
  await f.allow();
  await f.template();
  await f.rate("utility", "25");
  f.setSend(async () => { throw new AmbiguousProviderError("timeout"); });
  await f.publish();
  await f.tick();
  const unknown = await f.line();
  assert.deepEqual([unknown.outcome, unknown.state, unknown.amount], ["unknown", "pending", null]);
  await f.receipt("delivered", "wamid.recovered");
  const settled = await f.line();
  assert.deepEqual([settled.outcome, settled.amount], ["success", 25]);
  assert.equal(f.sends, 1);
}));

test("a task notification is attributed to the task", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  const task = await createNeoTask(f.db, f.actor, {
    requestId: randomUUID(), purpose: "Check an update", definition: { version: 1, completion: { kind: "verified_fact" } },
  }, start);
  await f.publish({ taskId: task.id });
  await f.tick();
  assert.equal((await f.line()).task_id, task.id);
}));

async function workspace(f: Awaited<ReturnType<typeof fixture>>) {
  return (await createNeoWorkspace(f.db, { actorUserId: f.participantId, name: "Cost workspace", environment: "test" })).id;
}

const breakCosts = (db: AppDatabase) => db.transaction(async (tx) => {
  await tx.execute(`CREATE FUNCTION refuse_cost() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'cost ledger refused'; END; $$`);
  await tx.execute("CREATE TRIGGER refuse_cost BEFORE INSERT ON neo_cost_events FOR EACH ROW EXECUTE FUNCTION refuse_cost()");
});

test("a failed cost write keeps one accepted send and leaves a workspace metering gap", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  const workspaceId = await workspace(f);
  await breakCosts(f.db);
  f.setSend(sent("wamid.gap"));
  const { id } = await f.publish({ workspaceId });
  await f.tick();
  await f.tick();
  assert.equal(f.sends, 1);
  assert.equal(await f.delivery(id), "accepted");
  assert.deepEqual(await f.db.query("SELECT source,source_operation_id,provider,budget_category FROM neo_cost_metering_gaps"),
    [{ source: "notification_send", source_operation_id: f.attemptId, provider: "meta", budget_category: "service" }]);
  await f.db.execute("DROP TRIGGER refuse_cost ON neo_cost_events");
  await f.receipt("delivered", "wamid.gap");
  assert.equal((await f.line()).workspace_id, workspaceId);
  assert.equal(await f.db.queryOne("SELECT 1 FROM neo_cost_metering_gaps"), undefined);
}));

test("a failed cost write without a workspace is audited and never resends", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  await breakCosts(f.db);
  const { id } = await f.publish();
  await f.tick();
  await f.tick();
  assert.equal(f.sends, 1);
  assert.equal(await f.delivery(id), "accepted");
  assert.deepEqual(await f.db.query("SELECT entity_type,entity_id FROM audit_logs WHERE action='notification.cost_unrecorded'"),
    [{ entity_type: "neo_notification_attempt", entity_id: f.attemptId }]);
}));

test("participant erasure removes notification cost lines and late receipts add none", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  f.setSend(sent("wamid.erased"));
  await f.publish();
  await f.tick();
  await f.line();
  await f.db.execute("UPDATE users SET identity_state='erased' WHERE id=$1", [f.participantId]);
  await f.receipt("delivered", "wamid.erased");
  assert.deepEqual(await f.lines(), []);
}));

test("the send estimate comes only from a rate record", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  const seen: Array<number | null> = [];
  f.runtime.hasBudget = async (_db, _intents, cost) => { seen.push(cost.estimatedMinor); return true; };
  const cost = { estimatedMinor: null, currency: "NGN" };
  await f.publish({ cost });
  await f.tick();
  await f.rate("service", "6.5");
  await f.publish({ cost });
  await f.tick();
  assert.deepEqual(seen, [null, 7]);
  assert.deepEqual(await f.db.query("SELECT estimated_minor FROM neo_notification_attempts ORDER BY estimated_minor NULLS FIRST"),
    [{ estimated_minor: null }, { estimated_minor: 7 }]);
}));

test("a held cost lock delays a send by a moment, never indefinitely", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  f.setSend(sent("wamid.locked"));
  const { id } = await f.publish();
  const schema = (await f.db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
  const peer = openDatabase(testPostgresDatabaseUrl(), { schema });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let locked!: () => void;
  const ready = new Promise<void>((resolve) => { locked = resolve; });
  const holder = peer.transaction(async (tx) => {
    await lockCostScope(tx, { environment: "test", participantId: f.participantId });
    locked();
    await held;
  });
  try {
    await ready;
    const timer = setTimeout(release, 8_000);
    const started = Date.now();
    await f.tick();
    clearTimeout(timer);
    assert.ok(Date.now() - started < 6_000, "the send waited on the cost lock");
    assert.equal(await f.delivery(id), "accepted");
    assert.equal(f.sends, 1);
  } finally {
    release();
    await holder;
    await peer.close();
  }
}));

test("an unusable rate leaves the estimate unknown and still sends", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  f.runtime.hasBudget = async () => true;
  await f.rate("service", "99999999999");
  const { id } = await f.publish({ cost: { estimatedMinor: null, currency: "NGN" } });
  await f.tick();
  assert.equal(await f.delivery(id), "accepted");
}));

test("an unestimated send in quiet hours is deferred, not held for lack of a budget", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  await setNotificationPreferences(f.db, f.participantId, { timezone: "Africa/Lagos", quietFrom: 0, quietTo: 1439 });
  f.runtime.hasBudget = async (_db, _intents, cost) => cost.estimatedMinor !== null;
  const { id } = await f.publish({ cost: { estimatedMinor: null, currency: "NGN" } });
  await f.tick();
  assert.equal(await f.delivery(id), "deferred");
}));

test("repeated receipts leave one unrecorded marker", () => withDb(async (f) => {
  await f.allow();
  await f.openWindow();
  f.setSend(sent("wamid.repeat"));
  await f.publish();
  await f.tick();
  for (const status of ["failed", "delivered", "delivered", "delivered"] as const) await f.receipt(status, "wamid.repeat");
  assert.equal((await f.db.query("SELECT 1 FROM audit_logs WHERE action='notification.cost_unrecorded'")).length, 1);
}));

const secret = "notification-pricing-test-secret";
const meta = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "token", phoneNumberId: route.addressId });
const otherNumber = defineChannelRoute({ ...route, routeId: "commerce-other", accountId: "other-business", addressId: "other-number",
  operationalProfile: { ...route.operationalProfile, displayAddress: "+2348019000012" } });
const bothNumbers = createChannelRouteDirectory(route, otherNumber);
type Fixture = Awaited<ReturnType<typeof fixture>>;
const regular = { pricing_model: "PMP", type: "regular", category: "service", billable: true };
const freeService = { pricing_model: "PMP", type: "free_customer_service", category: "service", billable: false };

/** A signed Meta status webhook, through the same entry the server uses. */
function webhook(f: Fixture, status: string, reference: string, pricing?: object, number = route) {
  const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: number.accountId, changes: [{ field: "messages", value: {
    messaging_product: "whatsapp", metadata: { display_phone_number: "2348000000000", phone_number_id: number.addressId },
    statuses: [{ id: reference, status, timestamp: "1797939000", recipient_id: phone.slice(1),
      biz_opaque_callback_data: `neo-notification:${f.attemptId}`, ...(pricing && { pricing }) }],
  } }] }] });
  return receiveWhatsAppCallback(f.db, { provider: meta, rawBody, channelRoutes: bothNumbers, environment: "test", now: start,
    signature: "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
    whatsappAccountTimeZone: f.runtime.whatsappAccountTimeZone });
}

async function heldSend(f: Fixture, reference: string) {
  await f.allow();
  await f.openWindow();
  await f.rate("service", "7", "1000");
  f.runtime.whatsappAccountTimeZone = "Africa/Lagos";
  const payer = (await createNeoWorkspace(f.db, { actorUserId: f.participantId, name: "Payer", environment: "test" })).id;
  await f.db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,period,effective_at,hard_ngn_minor)
    VALUES ($1,$2,'test','month','2026-12-01',100)`, [randomUUID(), payer]);
  f.setSend(async () => {
    const { deliveryId } = (await f.db.queryOne<{ deliveryId: string }>(
      'SELECT delivery_id AS "deliveryId" FROM neo_notification_attempts WHERE id=$1', [f.attemptId]))!;
    await reserveOperatingCost(f.db, { workspaceId: payer, environment: "test", sourceOperationId: deliveryId,
      attemptId: f.attemptId, category: "service", capability: "notifications", provider: "meta",
      occurredAt: new Date(start), estimateNgnMinor: "7" });
    return { providerReference: reference };
  });
  await f.publish();
  await f.tick();
  return async () => ({
    open: Number((await f.db.queryOne<{ count: string }>(
      "SELECT count(*) AS count FROM neo_cost_reservations WHERE settled_at IS NULL"))!.count),
    lines: (await f.lines()).map((line) => [line.state, line.amount]),
  });
}

test("Meta's charge in the delivery receipt settles the held line once, however often it is repeated", () => withDb(async (f) => {
  const now = await heldSend(f, "wamid.billed");
  await webhook(f, "delivered", "wamid.billed", regular);
  await webhook(f, "delivered", "wamid.billed", regular);
  await webhook(f, "read", "wamid.billed", regular);
  assert.deepEqual(await now(), { open: 0, lines: [["actual", 7]] });
  const stored = JSON.stringify(await f.db.query("SELECT * FROM neo_cost_events"));
  assert.ok(!stored.includes("wamid.billed"));
}));

test("Meta's zero pricing releases the hold, also when it arrives before delivery", () => withDb(async (f) => {
  const now = await heldSend(f, "wamid.free");
  await webhook(f, "sent", "wamid.free", freeService);
  assert.deepEqual(await now(), { open: 1, lines: [["pending", null]] });
  await webhook(f, "delivered", "wamid.free");
  assert.deepEqual(await now(), { open: 0, lines: [["actual", 0]] });
}));

test("pricing that arrives after delivery still settles the line", () => withDb(async (f) => {
  const now = await heldSend(f, "wamid.late");
  await webhook(f, "delivered", "wamid.late");
  assert.deepEqual(await now(), { open: 1, lines: [["pending", null]] });
  await webhook(f, "read", "wamid.late", regular);
  assert.deepEqual(await now(), { open: 0, lines: [["actual", 7]] });
}));

test("unclear or contradicting pricing keeps the hold", () => withDb(async (f) => {
  const now = await heldSend(f, "wamid.unclear");
  await webhook(f, "sent", "wamid.unclear", { category: "service", type: "a_new_type" });
  await webhook(f, "delivered", "wamid.unclear", regular);
  await webhook(f, "read", "wamid.unclear", freeService);
  assert.deepEqual(await now(), { open: 1, lines: [["pending", null]] });
}));

test("a charge stated for another category is not priced at this line's rate", () => withDb(async (f) => {
  const now = await heldSend(f, "wamid.category");
  await webhook(f, "delivered", "wamid.category", { ...regular, category: "marketing" });
  assert.deepEqual(await now(), { open: 1, lines: [["pending", null]] });
}));

test("pricing signed for another number never prices this one", () => withDb(async (f) => {
  const now = await heldSend(f, "wamid.other");
  await webhook(f, "sent", "wamid.other", freeService, otherNumber);
  await webhook(f, "delivered", "wamid.other");
  assert.deepEqual(await now(), { open: 1, lines: [["pending", null]] });
}));

test("a template Meta says was free is not priced", () => withDb(async (f) => {
  await f.allow();
  await f.template();
  await f.rate("utility", "25");
  f.setSend(sent("wamid.entry"));
  await f.publish();
  await f.tick();
  await webhook(f, "delivered", "wamid.entry", { type: "free_entry_point", category: "utility", billable: false });
  assert.deepEqual([(await f.line()).state, (await f.line()).amount], ["actual", 0]);
}));

/** One delivered-or-not service send that shares a hard limit with later work, with or without its own hold. */
async function limitedSend(f: Fixture, reference: string, held: boolean) {
  await f.allow();
  await f.openWindow();
  await f.rate("service", "7", "1000");
  f.runtime.whatsappAccountTimeZone = "Africa/Lagos";
  const payer = (await createNeoWorkspace(f.db, { actorUserId: f.participantId, name: "Payer", environment: "test" })).id;
  await f.db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,period,effective_at,hard_ngn_minor)
    VALUES ($1,$2,'test','month','2026-12-01',100)`, [randomUUID(), payer]);
  const reserve = async (sourceOperationId: string, attemptId: string) => (await reserveOperatingCost(f.db, {
    workspaceId: payer, environment: "test", sourceOperationId, attemptId, category: "service",
    capability: "notifications", provider: "meta", occurredAt: new Date(start), estimateNgnMinor: "7" })).kind;
  // The provider call times out, so the outcome is unknown until a receipt.
  f.setSend(async () => {
    if (held) {
      const { deliveryId } = (await f.db.queryOne<{ deliveryId: string }>(
        'SELECT delivery_id AS "deliveryId" FROM neo_notification_attempts WHERE id=$1', [f.attemptId]))!;
      assert.equal(await reserve(deliveryId, f.attemptId), "reserved");
    }
    throw new AmbiguousProviderError("timeout");
  });
  await f.publish(held ? {} : { workspaceId: payer });
  await f.tick();
  const recorded = () => f.db.queryOne<{ state: string; outcome: string; amount: number | null }>(
    "SELECT state,outcome,amount_minor::float8 AS amount FROM neo_current_cost_events");
  assert.deepEqual(await recorded(), { state: "pending", outcome: "unknown", amount: null });
  await webhook(f, "delivered", reference);
  const openHolds = async () => (await f.db.query("SELECT 1 FROM neo_cost_reservations WHERE settled_at IS NULL")).length;
  // An unpriced line with its own hold counts at the estimate. Without one it is unknown spend and pauses the limit.
  return { recorded, openHolds, unpriced: held ? "reserved" : "paused", next: () => reserve(randomUUID(), "next") };
}

for (const held of [true, false]) {
  const kind = held ? "held" : "unheld";
  for (const [name, pricing, amount] of [["billed", regular, 7], ["free", freeService, 0]] as const) {
    test(`a ${kind} send settled as ${name} by later pricing lets the next send reserve`, () => withDb(async (f) => {
      const send = await limitedSend(f, "wamid.next", held);
      assert.deepEqual(await send.recorded(), { state: "pending", outcome: "unknown", amount: null });
      assert.equal(await send.openHolds(), held ? 1 : 0);
      if (!held) assert.equal(await send.next(), "paused");
      await webhook(f, "read", "wamid.next", pricing);
      assert.deepEqual(await send.recorded(), { state: "actual", outcome: "success", amount });
      assert.equal(await send.openHolds(), 0);
      assert.equal(await send.next(), "reserved");
    }));
  }
  test(`a ${kind} delivered send that Meta never prices stays unknown spend`, () => withDb(async (f) => {
    const send = await limitedSend(f, "wamid.never", held);
    await webhook(f, "read", "wamid.never");
    assert.deepEqual(await send.recorded(), { state: "pending", outcome: "unknown", amount: null });
    assert.equal(await send.openHolds(), held ? 1 : 0);
    assert.equal(await send.next(), send.unpriced);
  }));
}

test("a notification priced by its receipt stays one line, with no reply line beside it", () => withDb(async (f) => {
  await heldSend(f, "wamid.once");
  await webhook(f, "delivered", "wamid.once", regular);
  await webhook(f, "read", "wamid.once", regular);
  assert.deepEqual(await f.db.query("SELECT capability, count(DISTINCT coalesce(corrects_id,id))::int AS lines FROM neo_cost_events GROUP BY capability"),
    [{ capability: "notifications", lines: 1 }]);
}));
