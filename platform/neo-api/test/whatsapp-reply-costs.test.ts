import "./support/block-network";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import test from "node:test";

import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { reserveOperatingCost } from "../src/shared/costs/budgets";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { getOutboxCommand } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import {
  createOutboxWhatsAppProvider, deliverWhatsAppOutboxCommand, receiveWhatsAppCallback, type WhatsAppSendCommandPayload,
} from "../src/shared/provider-runtime";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";

const secret = "reply-cost-test-secret";
const meta = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "token", phoneNumberId: "phone-commerce" });
// Lines are stamped with the real clock, and evidence is read from the day before them.
const now = new Date().toISOString();
const customer = "+2348019600051";
const stranger = "+2348019600052";
const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-primary", channel: "whatsapp", provider: "meta",
  accountId: "waba-commerce", addressId: "phone-commerce", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: { displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1",
    featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test" },
});
const other = defineChannelRoute({ ...route, routeId: "commerce-other", accountId: "waba-other", addressId: "phone-other",
  operationalProfile: { ...route.operationalProfile, displayAddress: "+2348019000012" } });
const channelRoutes = createChannelRouteDirectory(route, other);

const regular = { pricing_model: "PMP", type: "regular", category: "service", billable: true };
const free = { pricing_model: "PMP", type: "free_customer_service", category: "service", billable: false };
const sign = (rawBody: string) => "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");

async function fixture(t: import("node:test").TestContext) {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  await db.execute(`INSERT INTO neo_cost_rates (id, provider, product, model, operation, market, category, unit, currency,
      effective_at, tiers, monthly_free_units, source_url, verified_on, confidence)
    VALUES ('service','meta','whatsapp','','send','NG','service','message','NGN','2026-10-01',
      '[{"from":"0","minorPerUnit":"7"}]'::jsonb,1000,'https://pricing.example.test','2026-10-01','verified')`);
  const callback = (value: object, number = route) => {
    const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: number.accountId, changes: [{
      field: "messages", value: { messaging_product: "whatsapp",
        metadata: { display_phone_number: "2348019000011", phone_number_id: number.addressId }, ...value } }] }] });
    return receiveWhatsAppCallback(db, { provider: meta, rawBody, signature: sign(rawBody), channelRoutes,
      environment: "test", now, whatsappAccountTimeZone: "Africa/Lagos" });
  };
  const inbound = await callback({ contacts: [{ wa_id: customer.slice(1), profile: { name: "A" } }],
    messages: [{ from: customer.slice(1), id: "wamid.inbound", timestamp: "1798711200", type: "text", text: { body: "hi" } }] });
  const userId = (await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute(route, customer)!))!.userId;
  let calls = 0;
  const outbox = createOutboxWhatsAppProvider(db, meta, { sourceEventId: inbound!.event.id,
    aggregateId: `${route.routeId}:${customer}`, traceId: "trace", tenantId: route.tenantId, domain: route.domain });
  const reply = async (reference: string, message: Partial<WhatsAppOutboundMessage> = {}) => {
    const queued = await outbox.sendMessage({ toPhoneNumber: customer, messageType: "text", body: `reply ${calls}`,
        channelAddress: { routeId: route.routeId, businessAccountId: route.accountId, phoneNumberId: route.addressId }, ...message });
    const command = await getOutboxCommand(db, queued.providerMessageId.slice("outbox:".length));
    const provider = { ...meta, name: "meta", sendMessage: async () => { calls += 1; return { providerMessageId: reference }; } };
    const send = () => deliverWhatsAppOutboxCommand(db, command as never as Parameters<typeof deliverWhatsAppOutboxCommand>[1],
      provider as unknown as WhatsAppProvider);
    await send();
    return Object.assign(send, { command });
  };
  const receipt = (reference: string, status: string, pricing?: object, number = route) => callback({ statuses: [{ id: reference,
    status, timestamp: "1798711200", recipient_id: customer.slice(1), ...(pricing && { pricing }) }] }, number);
  const lines = async () => (await db.query<{
    participant_id: string | null; state: string; amount: number | null; disposition: string; receipt: string | null;
  }>(`SELECT participant_id, state, amount_minor::float8 AS amount, disposition, receipt_ref AS receipt
      FROM neo_current_cost_events ORDER BY recorded_at`));
  const outcome = async () => (await lines()).map((line) => [line.state, line.amount]);
  return { db, userId, reply, receipt, lines, outcome, get calls() { return calls; } };
}

test("an accepted reply is one open line for its verified sender, holding only a hash of the reference", async (t) => {
  const f = await fixture(t);
  const again = await f.reply("wamid.one");
  await again();
  const lines = await f.lines();
  assert.deepEqual(lines.map((line) => [line.participant_id, line.state, line.amount, line.disposition]),
    [[f.userId, "pending", null, "direct"]]);
  const stored = JSON.stringify(await f.db.query("SELECT * FROM neo_cost_events"));
  assert.ok(!stored.includes("wamid.one") && !stored.includes(customer.slice(1)) && !stored.includes("reply 0"));
  assert.ok(stored.includes(createHash("sha256").update("wamid.one").digest("hex")));
});

test("a reply to someone who did not send the signed message is overhead", async (t) => {
  const f = await fixture(t);
  await resolveCanonicalParticipant(f.db, canonicalEntryFromVerifiedRoute(route, stranger)!);
  await f.reply("wamid.stranger", { toPhoneNumber: stranger });
  assert.deepEqual((await f.lines()).map((line) => [line.participant_id, line.disposition]), [[null, "overhead"]]);
});

test("a charged reply settles once on delivery pricing, past the free allowance", async (t) => {
  const f = await fixture(t);
  await f.reply("wamid.paid");
  await f.receipt("wamid.paid", "sent", regular);
  assert.deepEqual(await f.outcome(), [["pending", null]]);
  await f.receipt("wamid.paid", "delivered", regular);
  await f.receipt("wamid.paid", "delivered", regular);
  await f.receipt("wamid.paid", "read", regular);
  assert.deepEqual(await f.outcome(), [["actual", 7]]);
});

test("a free reply settles at zero, whether pricing comes after the line or before it", async (t) => {
  const f = await fixture(t);
  await f.reply("wamid.after");
  await f.receipt("wamid.after", "sent", free);
  await f.receipt("wamid.before", "sent", free);
  await f.reply("wamid.before");
  assert.deepEqual(await f.outcome(), [["actual", 0], ["actual", 0]]);
});

test("unclear, contradicting or missing pricing leaves the line open", async (t) => {
  const f = await fixture(t);
  await f.reply("wamid.odd");
  await f.receipt("wamid.odd", "sent", { category: "service", type: "a_new_type" });
  await f.receipt("wamid.odd", "delivered", regular);
  await f.reply("wamid.plain");
  await f.receipt("wamid.plain", "delivered");
  assert.deepEqual(await f.outcome(), [["pending", null], ["pending", null]]);
});

test("pricing signed for another account never settles this number's reply", async (t) => {
  const f = await fixture(t);
  await f.reply("wamid.cross");
  await f.receipt("wamid.cross", "delivered", free, other);
  await f.receipt("wamid.cross", "delivered", regular, other);
  assert.deepEqual(await f.outcome(), [["pending", null]]);
});

test("templates are not measured here and a failed write never repeats or fails the send", async (t) => {
  const f = await fixture(t);
  await f.reply("wamid.template", { messageType: "template", template: { name: "n", languageCode: "en", components: [] } });
  assert.deepEqual(await f.lines(), []);
  await f.db.execute(`CREATE FUNCTION refuse_cost() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
  await f.db.execute("CREATE TRIGGER refuse_cost BEFORE INSERT ON neo_cost_events FOR EACH ROW EXECUTE FUNCTION refuse_cost()");
  await f.reply("wamid.refused");
  assert.equal(f.calls, 2, "one send each");
  assert.deepEqual(await f.lines(), []);
});

test("a reply sent again by a later attempt is a second message, a repeated attempt is not", async (t) => {
  const f = await fixture(t);
  const send = await f.reply("wamid.first");
  await send();
  assert.equal((await f.lines()).length, 1);
  await deliverWhatsAppOutboxCommand(f.db, { ...send.command, attempts: send.command.attempts + 1 } as never,
    { ...meta, name: "meta", sendMessage: async () => ({ providerMessageId: "wamid.second" }) } as unknown as WhatsAppProvider);
  await f.receipt("wamid.first", "delivered", regular);
  await f.receipt("wamid.second", "delivered", regular);
  assert.deepEqual(await f.outcome(), [["actual", 7], ["actual", 7]]);
});

test("an unpriced reply does not pause or reduce anyone's operating limit", async (t) => {
  const f = await fixture(t);
  const workspaceId = (await createNeoWorkspace(f.db, { actorUserId: f.userId, name: "Own", environment: "test" })).id;
  await f.db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,period,effective_at,hard_ngn_minor)
    VALUES ($1,$2,'test','month','2026-10-01',7)`, [randomUUID(), workspaceId]);
  await f.reply("wamid.limit");
  assert.deepEqual(await f.outcome(), [["pending", null]]);
  assert.equal((await reserveOperatingCost(f.db, { workspaceId, participantId: f.userId, environment: "test",
    sourceOperationId: "next", attemptId: "one", category: "service", capability: "notifications", provider: "meta",
    occurredAt: new Date(), estimateNgnMinor: "7" })).kind, "reserved");
});

test("an accepted reply is still measured when saving its delivery fails", async (t) => {
  const f = await fixture(t);
  await f.db.execute(`CREATE FUNCTION refuse_save() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
  await f.db.execute("CREATE TRIGGER refuse_save BEFORE INSERT OR UPDATE ON message_events FOR EACH STATEMENT EXECUTE FUNCTION refuse_save()");
  await assert.rejects(f.reply("wamid.unsaved"), { name: "AmbiguousProviderError" });
  assert.deepEqual(await f.outcome(), [["pending", null]]);
});
