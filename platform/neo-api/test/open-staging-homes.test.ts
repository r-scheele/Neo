import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { privateHomesRoute, readEnv } from "../src/shared/env";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";

const source = {
  ...Object.fromEntries(["PAYMENT", "LOGISTICS", "AI", "IDENTITY", "NIN", "UPLOAD"].map((name) => [`MOCK_${name}_PROVIDER`, "true"])),
  APP_ENV: "staging",
  STAGING_OPEN_ACCESS_ENABLED: "true", STAGING_SAVED_REQUESTS_ENABLED: "true",
  APP_URL: "https://stage.example.test",
  DATABASE_URL: "postgresql://localhost:5549/staging_fixture",
  AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing",
  PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test",
  PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test",
  PRODUCTION_FORBIDDEN_HOSTS: "production.example.test",
  PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures",
  PRODUCTION_FORBIDDEN_WABA_IDS: "10001",
  PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001",
  STAGING_ALLOWED_RECIPIENT_PHONES: "",
  CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
  AUTOMATED_COMMERCE_WRITES_ENABLED: "true",
  PAYSTACK_SECRET_KEY: "sk_test_synthetic_fixture",
  CLOSED_BETA_PHONE_NUMBERS: "",
  MOCK_WHATSAPP_PROVIDER: "false",
  META_APP_SECRET: "synthetic-app-secret",
  META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic-verify-token",
  META_CREDENTIAL_VERSION: "fixture-rotation-1",
  META_WHATSAPP_ACCESS_TOKEN: "synthetic-access-token",
  META_WHATSAPP_PHONE_NUMBER_ID: "20002",
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10002",
};

const routes = [
  { routeId: "commerce-primary", domain: "commerce", businessAccountId: "10002", phoneNumberId: "20002",
    displayPhoneNumber: "+2348000000010", credentialProfileId: "commerce-fixture",
    eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1" },
  { routeId: "homes-primary", domain: "homes", businessAccountId: "10002", phoneNumberId: "20003",
    displayPhoneNumber: "+2348000000011", credentialProfileId: "homes-fixture",
    eventContractVersion: "neo-homes-provider-events-v1", turnContractVersion: "neo-homes-whatsapp-turn-v1" },
].map((route) => ({ ...route, tenantId: "neo", environment: "staging", credentialVersion: "fixture-rotation-1",
  featureProfileId: "fixture-features", templateProfileId: "fixture-templates", flowProfileId: "fixture-flows",
  evidenceProfileId: "fixture-evidence", enabled: true }));

const binding = { routeId: "commerce-primary", tenantId: "neo", homesTenantId: "neo-homes", accountId: "10002", addressId: "20002" };
const localMapping = { ...binding, catalogue: "local" };
const single = { ...source, STAGING_PRIVATE_TURNS_ENABLED: "true", STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify(localMapping) };

test("local catalogue requires the one approved public Commerce sender", () => {
  for (const settings of [single, { ...single, WHATSAPP_NUMBER_ROUTES: JSON.stringify([routes[0]]) }]) {
    assert.deepEqual(privateHomesRoute(readEnv(settings)), { ...binding, provider: "meta" });
  }
  for (const invalid of [binding, { ...localMapping, catalogue: "other" }, { ...localMapping, extra: 1 },
    ...["tenantId", "homesTenantId", "routeId", "accountId", "addressId"].map(key => ({ ...localMapping, [key]: "other" }))]) {
    assert.throws(() => readEnv({ ...single, STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify(invalid) }), /STAGING_PRIVATE_HOMES_ROUTE/);
  }
  for (const override of [{ APP_ENV: "production" }, { HOMES_ENABLED: "true" },
    ...[{ enabled: false }, { domain: "homes" }, { turnContractVersion: "other" }, { businessAccountId: "other" },
      { phoneNumberId: "other" }, { environment: "production" }, { routeId: "other" }].map(change =>
      ({ WHATSAPP_NUMBER_ROUTES: JSON.stringify([{ ...routes[0], ...change }]) })), { STAGING_PRIVATE_TURNS_ENABLED: "false" },
    { STAGING_OPEN_ACCESS_ENABLED: "false" }, { STAGING_SAVED_REQUESTS_ENABLED: "false" },
    { WHATSAPP_NUMBER_ROUTES: JSON.stringify([routes[0], { ...routes[1], enabled: false }]) },
    { WHATSAPP_NUMBER_ROUTES: JSON.stringify([{ ...routes[0], tenantId: "other" }]),
      STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify({ ...localMapping, tenantId: "other" }) }]) {
    assert.throws(() => readEnv({ ...single, ...override }), /STAGING_PRIVATE_HOMES_ROUTE/);
  }
});

for (const mode of ["enabled", "retired", "local"] as const) test("signed international rental search with Homes " + mode, async t => {
  const enabled = mode !== "retired";
  const mapping = mode === "local" ? binding : { ...binding, homesTenantId: "homes-test" };
  const settings = { ...source, STAGING_PRIVATE_TURNS_ENABLED: "true",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([routes[0], { ...routes[1], tenantId: mapping.homesTenantId, enabled }]),
    WHATSAPP_ROUTE_ACCESS_TOKENS: JSON.stringify({ "homes-fixture": "synthetic-homes-route-token" }) };
  const mapped = { ...settings, STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify(mapping) };
  if (!enabled) assert.throws(() => readEnv(mapped), /STAGING_PRIVATE_HOMES_ROUTE/);
  const env = readEnv(mode === "local" ? single : enabled ? mapped : settings);
  assert.equal(env.STAGING_ALLOWED_RECIPIENT_PHONES?.length ?? 0, 0);
  assert.equal(env.CLOSED_BETA_PHONE_NUMBERS?.length ?? 0, 0);
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const phone = "+14165550132";
  const providerMessageId = "wamid." + randomUUID();
  const sent: WhatsAppOutboundMessage[] = [];
  const { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = createMetaWhatsAppProviderFromEnv(env);
  const provider = {
    name: "meta", verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch,
    sendMessage(message: WhatsAppOutboundMessage) {
      sent.push(message);
      return { providerMessageId };
    },
  };
  const server = createAppServer({ db, env, workerEnabled: () => true, whatsappProvider: provider,
    whatsappProvidersByRouteId: new Map((mode === "local" ? routes.slice(0, 1) : routes).map(r => [r.routeId, provider])) });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const text = "I’m looking for a one-bedroom apartment in Karsana. My budget is like 3m per year.";
    const payload = { type: "text", text: { body: text } };
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: source.META_WHATSAPP_PHONE_NUMBER_ID },
        messages: [{ id: "wamid." + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), from: phone.slice(1), ...payload }] } }] }] });
    const signature = "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(body).digest("hex");
    const response = await fetch("http://127.0.0.1:" + port + "/webhooks/whatsapp", {
      method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body,
    });
    const receipt = await response.text();
    assert.equal(response.status, 200, receipt);
    const { inboxEventId } = JSON.parse(receipt) as { inboxEventId: string };
    const completed = () => db.queryOne(`SELECT i.id FROM inbox_events i
      JOIN outbox_commands o ON o.provider_reference=$2 AND o.command_type='whatsapp_send'
      WHERE i.id=$1 AND i.status='completed' AND o.status='completed'`, [inboxEventId, providerMessageId]);
    for (let i = 0; i < 150 && !await completed(); i++) await delay(100);
    assert.ok(await completed(), "signed event and outbound reply did not complete");
    assert.equal(sent.length, 1);
    const reply = sent[0]!;
    assert.equal(reply.toPhoneNumber, phone);
    assert.deepEqual(reply.channelAddress, {
      routeId: mapping.routeId, businessAccountId: mapping.accountId, phoneNumberId: mapping.addressId,
    });
    assert.deepEqual(await db.query("SELECT id, status, provider_reference FROM outbox_commands WHERE command_type='whatsapp_send'"),
      [{ id: reply.commandContext?.commandId, status: "completed", provider_reference: providerMessageId }]);
    const answer = reply?.body ?? reply?.interactive?.body ?? "";
    const rows = await db.query(`SELECT s.tenant_id, s.source_route_id, s.status, s.notification_consent, p.canonical_phone
      FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id`);
    t.diagnostic(JSON.stringify({ answer, rows }));
    if (enabled) {
      assert.match(answer, /Karsana/i);
      assert.match(answer, /alerts aren’t available/i);
      assert.deepEqual(rows, [{ tenant_id: mapping.homesTenantId, source_route_id: mapping.routeId,
        status: "draft", notification_consent: false, canonical_phone: phone }]);
    } else {
      assert.match(answer, /Nothing was saved/i);
      assert.deepEqual(rows, []);
      assert.deepEqual(await db.query("SELECT id FROM homes_participants"), []);
    }
    for (const table of ["neo_demand_requests", "homes_match_alerts", "neo_notification_intents", "neo_notification_attempts", "homes_listings"]) {
      assert.deepEqual(await db.query("SELECT 1 FROM " + table), [], table);
    }
    assert.deepEqual(await db.query("SELECT id FROM homes_search_events WHERE event_type IN ('commerce_watch_registered','commerce_watch_simulated')"), []);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
