import "./support/block-network";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../src/shared/db";
import { claimNextInboxEvent } from "../src/shared/durable-queue";
import { CHANNEL_ROUTE_SCHEMA_VERSION, createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { createMetaWhatsAppProvider, metaWhatsAppPricingEvidence } from "../src/shared/whatsapp-provider";

const secret = "pricing-evidence-test-secret";
const provider = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "token", phoneNumberId: "phone-commerce" });
const now = "2026-12-31T10:00:00.000Z";
const recipient = "2348000000001";

function route(domain: string) {
  return defineChannelRoute({
    schemaVersion: CHANNEL_ROUTE_SCHEMA_VERSION, routeId: `${domain}-primary`, channel: "whatsapp", provider: "meta",
    accountId: `waba-${domain}`, addressId: `phone-${domain}`, tenantId: `tenant-${domain}`, domain, environment: "test",
    eventContractVersion: `neo-${domain}-provider-events-v1`, turnContractVersion: `${domain}-whatsapp-turn-v1`,
    operationalProfile: {
      displayAddress: `+234800000000${domain.length % 10}`, credentialProfileId: `${domain}-credential`, credentialVersion: `${domain}-test-a`,
      featureProfileId: `${domain}-feature`, templateProfileId: `${domain}-templates`, flowProfileId: `${domain}-flows`,
      evidenceProfileId: `${domain}-evidence`,
    },
    enabled: true,
  });
}
const channelRoutes = createChannelRouteDirectory(route("commerce"), route("homes"));

const pricing = { billable: true, pricing_model: "PMP", category: "service", type: "regular" };
const status = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, status: "delivered", timestamp: "1798711200", recipient_id: recipient, ...extra });
const entry = (domain: string, statuses: unknown[], account = `waba-${domain}`) => ({ id: account, changes: [{ field: "messages", value: {
  messaging_product: "whatsapp", metadata: { display_phone_number: "2348000000000", phone_number_id: `phone-${domain}` }, statuses,
} }] });
const body = (...entries: unknown[]) => JSON.stringify({ object: "whatsapp_business_account", entry: entries });
const sign = (rawBody: string) => "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

async function fixture(t: import("node:test").TestContext) {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const receive = (rawBody: string, extra: object = {}) => receiveWhatsAppCallback(db,
    { provider, rawBody, signature: sign(rawBody), channelRoutes, environment: "test", now, ...extra });
  const rows = () => db.query<{ tenant_id: string; domain: string; conversation_key: string; status: string; payload_json: string; result_json: string | null }>(
    "SELECT tenant_id, domain, conversation_key, status, payload_json, result_json FROM inbox_events ORDER BY receipt_order");
  const evidence = async () => (await rows()).filter(row => row.conversation_key.endsWith(":pricing"));
  const others = async () => (await rows()).filter(row => !row.conversation_key.endsWith(":pricing"));
  return { db, receive, rows, evidence, others };
}

test("a signed receipt keeps only bounded pricing fields, once, with nothing personal", async t => {
  const { db, receive, evidence } = await fixture(t);
  const wamid = "wamid.HBgNMjM0ODAwMDAwMDAwMRUCABEYEjk";
  const rawBody = body(entry("commerce", [status(wamid, {
    biz_opaque_callback_data: "neo-notification:private-callback",
    conversation: { id: "conversation-secret" }, extra: "nothing",
    pricing: { ...pricing, note: "call 2348000000001" },
  })]));
  await receive(rawBody);
  await receive(rawBody);

  const stored = await evidence();
  assert.equal(stored.length, 1);
  assert.deepEqual([stored[0].tenant_id, stored[0].domain, stored[0].status], ["tenant-commerce", "commerce", "completed"]);
  assert.deepEqual(JSON.parse(stored[0].payload_json), {
    kind: "meta_pricing_evidence", routeId: "commerce-primary", accountId: "waba-commerce", addressId: "phone-commerce",
    receipts: [{ providerReferenceSha256: hash(wamid), status: "delivered", occurredAt: "2026-12-31T10:00:00.000Z",
      billable: true, pricingModel: "PMP", category: "service", type: "regular" }],
  });
  for (const secretText of [wamid, recipient, "private-callback", "conversation-secret", "note"]) {
    assert.ok(!(stored[0].payload_json + stored[0].result_json).includes(secretText), secretText);
  }
  assert.equal(await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" }), undefined);
});

test("missing or malformed pricing records nothing and leaves receipt processing as it was", async t => {
  const { receive, evidence, others } = await fixture(t);
  const bad = [undefined, null, "regular", [pricing], {}, { billable: true }, { category: 7 }, { category: "x".repeat(41) },
    { category: "2348000000001" }, { category: "service charge" }];
  for (const [index, value] of bad.entries()) {
    const rawBody = body(entry("commerce", [status(`wamid.bad${index}`, { pricing: value })]));
    assert.equal((await receive(rawBody))?.event.eventType, "whatsapp_status");
  }
  assert.deepEqual(await evidence(), []);
  assert.equal((await others()).length, bad.length, "each receipt keeps its usual row");

  // Unusable optional fields are dropped one by one.
  assert.deepEqual(metaWhatsAppPricingEvidence(body(entry("commerce", [status("wamid.partial", {
    timestamp: "soon", pricing: { category: "utility", billable: "yes", type: "2348000000001", subtype: 1, pricing_model: {} },
  })]))).map(item => [item.providerReference, item.pricing]),
  [["wamid.partial", { providerReferenceSha256: hash("wamid.partial"), status: "delivered", category: "utility" }]], "no callback data needed");
  // Documented values with a hyphen or a subtype are kept.
  assert.deepEqual(metaWhatsAppPricingEvidence(body(entry("commerce", [status("wamid.intl", { status: "sent",
    pricing: { category: "authentication-international", type: "free_customer_service", subtype: "example_subtype" } })])))[0].pricing,
  { providerReferenceSha256: hash("wamid.intl"), status: "sent", occurredAt: "2026-12-31T10:00:00.000Z",
    category: "authentication-international", type: "free_customer_service", subtype: "example_subtype" });
  for (const text of ["not json", "null", JSON.stringify({ object: "page" })]) assert.deepEqual(metaWhatsAppPricingEvidence(text), []);
});

test("pricing changes nothing about the receipt row or the result returned", async t => {
  const first = await fixture(t);
  const second = await fixture(t);
  const plain = await first.receive(body(entry("commerce", [status("wamid.same")])));
  const priced = await second.receive(body(entry("commerce", [status("wamid.same", { pricing })])));
  assert.deepEqual([priced!.event.eventType, priced!.duplicate], [plain!.event.eventType, plain!.duplicate]);
  assert.deepEqual(await second.others(), await first.others());
  assert.equal((await second.evidence()).length, 1);
});

test("evidence is stored per registered number and never for another account", async t => {
  const { receive, evidence, rows } = await fixture(t);
  await receive(body(
    entry("commerce", [status("wamid.c", { pricing })]),
    entry("homes", [status("wamid.h", { pricing: { ...pricing, category: "utility" } })]),
    entry("commerce", [status("wamid.stranger", { pricing })], "waba-stranger"),
  ), { receiveApplicationStatuses: async () => true });
  const stored = await evidence();
  assert.deepEqual(stored.map(row => [row.tenant_id, JSON.parse(row.payload_json).receipts.map((r: { category: string }) => r.category)]),
    [["tenant-commerce", ["service"]], ["tenant-homes", ["utility"]]]);
  assert.equal((await rows()).length, 2, "a claimed receipt adds only its evidence");
  assert.ok(!stored.some(row => row.payload_json.includes(hash("wamid.stranger"))));

  const rawBody = body(entry("commerce", [status("wamid.unsigned", { pricing })]));
  await assert.rejects(receive(rawBody, { signature: sign(rawBody + " ") }), /signature/);
  await receive(rawBody, { channelRoutes: undefined, environment: undefined });
  assert.equal((await evidence()).length, 2, "no registered route, no evidence");
});

test("a failed evidence write never fails or changes the receipt", async t => {
  const { db, receive, evidence, others } = await fixture(t);
  await db.execute(`CREATE FUNCTION refuse_pricing() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
  await db.execute(`CREATE TRIGGER refuse_pricing BEFORE INSERT ON inbox_events FOR EACH ROW
    WHEN (NEW.conversation_key LIKE '%:pricing') EXECUTE FUNCTION refuse_pricing()`);
  const result = await receive(body(entry("commerce", [status("wamid.refused", { pricing })])));
  assert.equal(result?.event.eventType, "whatsapp_status");
  assert.equal((await others()).length, 1);
  assert.deepEqual(await evidence(), []);
});
