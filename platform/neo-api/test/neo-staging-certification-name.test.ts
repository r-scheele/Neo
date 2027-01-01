import assert from "node:assert/strict";
import test from "node:test";
import { composeItemAlerts } from "../src/entry/item-alerts";
import type { AppDatabase } from "../src/shared/db";
import { readEnv, type RuntimeEnv } from "../src/shared/env";
import { providerCertificationTargetsFromEnv, type ProviderCertificationTarget } from "../src/shared/provider-certification";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { configuredStagingWhatsAppRoute, whatsappNumberRouteCertificationTarget } from "../src/shared/whatsapp-routing";

// The configuration a real staging server reads at startup, with synthetic values and no transport.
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
      alerts: composeItemAlerts(db, config, { tenantId: "neo", origin: "https://stage.example.test", deployed: true },
        routes, providers, targets, { routeId: route.routeId, allowsCost: async () => true, reserve: async () => true }),
    };
  };
  return { env, route, target, compose };
}

test("the configuration staging starts with composes item alerts", () => {
  const { env, target, compose } = staging();
  assert.equal(target().environment, "staging-fixture");
  const composed = compose({} as AppDatabase, env);
  assert.ok(composed.alerts, "item alerts");
});

test("only the configured, well-formed staging certification name composes", () => {
  const { env, target, compose } = staging();
  const none = (config: RuntimeEnv, certified?: ProviderCertificationTarget) => {
    const composed = compose({} as AppDatabase, config, certified);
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
