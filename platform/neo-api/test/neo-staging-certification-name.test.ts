import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { composeItemAlerts } from "../src/entry/item-alerts";
import { composeReminderDelivery } from "../src/entry/reminder-delivery";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { readEnv, stagingReminderPermission, type RuntimeEnv } from "../src/shared/env";
import { providerCertificationTargetsFromEnv, recordProviderCertification, requiredCertificationChecks,
  type ProviderCertificationTarget } from "../src/shared/provider-certification";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { configuredStagingWhatsAppRoute, whatsappNumberRouteCertificationTarget } from "../src/shared/whatsapp-routing";

// The configuration a real staging server reads at startup, with synthetic values and no transport.
const hour = 3_600_000;
const source = () => ({
  APP_ENV: "staging", MOCK_WHATSAPP_PROVIDER: "false", MOCK_PAYMENT_PROVIDER: "true", MOCK_LOGISTICS_PROVIDER: "true",
  MOCK_AI_PROVIDER: "true", MOCK_IDENTITY_PROVIDER: "true", MOCK_NIN_PROVIDER: "true", MOCK_UPLOAD_PROVIDER: "true",
  APP_URL: "https://stage.example.test", DATABASE_URL: "postgresql://localhost:5549/staging_fixture",
  AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing", PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-fixture",
  PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test", PRODUCTION_FORBIDDEN_HOSTS: "production.example.test",
  PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures", PRODUCTION_FORBIDDEN_WABA_IDS: "10001",
  PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001",
  META_APP_SECRET: "synthetic-meta-app", META_WHATSAPP_ACCESS_TOKEN: "synthetic-meta", META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic-verify",
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10002", META_WHATSAPP_PHONE_NUMBER_ID: "20002", META_CREDENTIAL_VERSION: "fixture-rotation-1",
  WHATSAPP_NUMBER_ROUTES: JSON.stringify([{ routeId: "commerce-primary", domain: "commerce", businessAccountId: "10002",
    phoneNumberId: "20002", displayPhoneNumber: "+2348000000010", credentialProfileId: "commerce-fixture",
    eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1",
    tenantId: "neo", environment: "staging", credentialVersion: "fixture-rotation-1", featureProfileId: "fixture-features",
    templateProfileId: "fixture-templates", flowProfileId: "fixture-flows", evidenceProfileId: "fixture-evidence", enabled: true }]),
  PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348000000010", STAGING_OPEN_ACCESS_ENABLED: "true", STAGING_PRIVATE_TURNS_ENABLED: "true",
  STAGING_SAVED_REQUESTS_ENABLED: "true", STAGING_PERSONAL_ITEMS_ENABLED: "true", NEO_TASK_WAKE_PRODUCTION_ENABLED: "true",
  STAGING_REMINDER_ZERO_CHARGE: JSON.stringify({ routeId: "commerce-primary", accountId: "10002", phoneNumberId: "20002",
    verifiedAt: new Date(Date.now() - hour).toISOString(), expiresAt: new Date(Date.now() + 24 * hour).toISOString() }),
});

function staging(env: RuntimeEnv = readEnv(source())) {
  const route = configuredStagingWhatsAppRoute(env);
  const routes = new Map([[route.routeId, route]]);
  // As the server derives it: the certification environment is the configured name.
  const target = (config: RuntimeEnv = env) => whatsappNumberRouteCertificationTarget(route,
    providerCertificationTargetsFromEnv(config, { whatsapp: "meta", payment: "paystack", logistics: "kwik", payout: "disabled" }).whatsapp);
  const providers = new Map([[route.routeId, { name: "meta" } as WhatsAppProvider]]);
  const compose = (db: AppDatabase, config: RuntimeEnv = env, certified: ProviderCertificationTarget = target(config)) => {
    const targets = new Map([[route.routeId, certified]]);
    return {
      reminders: composeReminderDelivery(db, config, routes, providers, targets, stagingReminderPermission(env)),
      alerts: composeItemAlerts(db, config, { tenantId: "neo", origin: "https://stage.example.test", deployed: true },
        routes, providers, targets, { routeId: route.routeId, allowsCost: async () => true, reserve: async () => true }),
    };
  };
  return { env, route, target, compose };
}

test("the configuration staging starts with composes reminders and item alerts", () => {
  const { env, target, compose } = staging();
  assert.equal(target().environment, "staging-fixture");
  const composed = compose({} as AppDatabase, env);
  assert.ok(composed.reminders, "reminders");
  assert.ok(composed.alerts, "item alerts");
});

test("only the configured, well-formed staging certification name composes", () => {
  const { env, target, compose } = staging();
  const none = (config: RuntimeEnv, certified?: ProviderCertificationTarget) => {
    const composed = compose({} as AppDatabase, config, certified);
    assert.equal(composed.reminders, undefined, `reminders ${config.PROVIDER_CERTIFICATION_ENVIRONMENT}`);
    assert.equal(composed.alerts, undefined, `item alerts ${config.PROVIDER_CERTIFICATION_ENVIRONMENT}`);
  };
  for (const name of [undefined, "staging", "staging-", "staging- spaced", "production", "test"]) {
    assert.throws(() => readEnv({ ...source(), PROVIDER_CERTIFICATION_ENVIRONMENT: name }), /PROVIDER_CERTIFICATION_ENVIRONMENT/);
    // Even a target carrying that very name is refused.
    none({ ...env, PROVIDER_CERTIFICATION_ENVIRONMENT: name }, { ...target(), environment: name ?? "staging" });
  }
  // A target from another staging environment, and the identity checks that were already there.
  none(env, { ...target(), environment: "staging-other" });
  none(env, { ...target(), credentialVersion: "older" });
  none({ ...env, META_WHATSAPP_PHONE_NUMBER_ID: "20009" }, target());
  none({ ...env, META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10009" }, target());
  none({ ...env, APP_ENV: "production" }, target());
});

test("a reminder is available only under a certification recorded for the configured name", async () => {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    const { route, target, compose } = staging();
    const now = Date.now();
    const at = new Date(now).toISOString();
    await db.execute(
      `INSERT INTO neo_cost_rates (id, provider, product, model, operation, market, category, unit, currency, effective_at,
         tiers, monthly_free_units, source_url, verified_on, confidence, expires_at)
       VALUES ($1,'meta','whatsapp','','send','NG','service','message','NGN',$2,'[{"from":"0","minorPerUnit":"0"}]'::jsonb,0,
         'https://pricing.example.test/rates',$3,'verified',$4)`,
      [randomUUID(), new Date(now - hour).toISOString(), at.slice(0, 10), new Date(now + hour).toISOString()]);
    const certify = (environment: string) => recordProviderCertification(db, {
      actor: { actorType: "system", actorId: "fixture" }, target: { ...target(), environment }, idempotencyKey: randomUUID(),
      startedAt: at, completedAt: at, expiresAt: new Date(now + hour).toISOString(),
      checks: requiredCertificationChecks("whatsapp").map(name => ({ name, status: "passed", observedAt: at, evidence: { drill: name } })),
    });
    const reminders = compose(db).reminders!;
    const available = () => reminders.available(route, "+2348019700011");
    assert.equal(await available(), false);
    await certify("staging-other");
    assert.equal(await available(), false);
    await certify("staging-fixture");
    assert.equal(await available(), true);
  } finally {
    await db.close();
  }
});
