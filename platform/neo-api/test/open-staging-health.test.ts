import "./support/block-network";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";

test("staging health reports effective public access independently of the product beta flags", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  for (const open of [true, false]) {
    const env = {
      APP_ENV: "staging", APP_URL: "https://staging.example.test", DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL,
      AUTH_SESSION_SECRET: "synthetic-auth-secret-for-http-testing",
      PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-http", PROCESS_ROLE: "web",
      META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10001", META_WHATSAPP_PHONE_NUMBER_ID: "20002",
      PRODUCTION_FORBIDDEN_HOSTS: ["production.example.test"], PRODUCTION_FORBIDDEN_DB_HOSTS: ["production-db.example.test"],
      PRODUCTION_FORBIDDEN_WABA_IDS: ["10000"], PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: ["20001"],
      STAGING_OPEN_ACCESS_ENABLED: open, STAGING_ALLOWED_RECIPIENT_PHONES: ["+2348000000001"],
      CLOSED_BETA_PROVIDER_WRITES_ENABLED: true, CLOSED_BETA_PHONE_NUMBERS: ["+2348000000001"],
      MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
      MOCK_IDENTITY_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, MOCK_NIN_PROVIDER: true,
    } as RuntimeEnv;
    const server = createAppServer({ db, env });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/health`);
      assert.equal(response.status, 200);
      const health = await response.json() as { whatsappMocked: boolean; publicTesting: unknown; capabilityTruth: { profile: string }; closedBeta: { enabled: boolean; testerCount: number } };
      assert.equal(health.whatsappMocked, true);
      assert.deepEqual(health.publicTesting, { commerce: open, homes: open, stagingOpenAccess: open });
      assert.equal(health.capabilityTruth.profile, open ? "public_beta" : "closed_beta");
      assert.equal(health.closedBeta.enabled, !open);
      assert.equal(health.closedBeta.testerCount, open ? 0 : 1);
    } finally {
      server.close();
    }
  }
});
