import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readEnv, validateEnvironmentIsolation, type AppEnv, type RuntimeEnv } from "../src/shared/env";

const mocks = [
  "MOCK_WHATSAPP_PROVIDER", "MOCK_PAYMENT_PROVIDER", "MOCK_LOGISTICS_PROVIDER",
  "MOCK_AI_PROVIDER", "MOCK_IDENTITY_PROVIDER", "MOCK_NIN_PROVIDER", "MOCK_UPLOAD_PROVIDER",
] as const;

const source = {
  ...Object.fromEntries(mocks.map((field) => [field, "true"])),
  APP_URL: "https://stage.example.test",
  DATABASE_URL: "postgresql://localhost:5549/staging_fixture",
  AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing",
  PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test",
  PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test",
  PRODUCTION_FORBIDDEN_HOSTS: "production.example.test",
  PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures",
  PRODUCTION_FORBIDDEN_WABA_IDS: "10001",
  PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001",
  STAGING_ALLOWED_RECIPIENT_PHONES: "+2348000000001",
};

test("staging configuration is explicit and staging markers cannot fall through to local", () => {
  for (const APP_ENV of [undefined, "", "local", "test", "production"]) {
    assert.throws(() => readEnv({ ...source, APP_ENV }), /APP_ENV.*staging/);
  }
  const env = readEnv({ ...source, APP_ENV: "staging" });
  assert.equal(env.AUTOMATED_COMMERCE_WRITES_ENABLED, false);
  assert.equal(env.WHATSAPP_DELIVERY_MODE, "outbox");
  assert.equal(env.PAYMENT_DELIVERY_MODE, "outbox");
  assert.equal(env.LOGISTICS_DELIVERY_MODE, "outbox");
  assert.equal(readEnv({ DATABASE_URL: source.DATABASE_URL }).APP_ENV, "local");
});

test("staging environment isolation rejects each poisoned target without echoing its value", () => {
  for (const [field, value] of Object.entries({
    DATABASE_URL: "postgresql://SYNTHETIC_SECRET@DB.PRODUCTION.EXAMPLE.TEST.:5549/staging_fixture",
    APP_URL: "https://production.example.test",
    MINIO_BUCKET: "production-fixtures",
    PAYSTACK_SECRET_KEY: "sk_live_SYNTHETIC_SECRET",
    FLUTTERWAVE_SECRET_KEY: "FLWSECK-SYNTHETIC_SECRET",
    CLOSED_BETA_REAL_MONEY_ENABLED: "true",
    PAYOUT_TRANSFERS_ENABLED: "true",
    PAYMENT_REFUNDS_ENABLED: "true",
    META_WHATSAPP_PHONE_NUMBER_ID: "20001",
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10001",
    META_GRAPH_API_VERSION: "unexpected/path",
    STAGING_ALLOWED_RECIPIENT_PHONES: "",
  })) {
    assert.throws(() => readEnv({ ...source, APP_ENV: "staging", [field]: value }), (error: unknown) => {
      assert.ok(error instanceof Error);
      return error.message.includes(field) && !error.message.includes("SYNTHETIC_SECRET");
    }, field);
  }
});

test("exact shared WABA acknowledgement cannot authorize a production sender", () => {
  const shared = { ...source, APP_ENV: "staging", META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10001",
    META_WHATSAPP_PHONE_NUMBER_ID: "20002", STAGING_ACKNOWLEDGED_SHARED_WABA_ID: "10001" };
  assert.doesNotThrow(() => readEnv(shared));
  assert.throws(() => readEnv({ ...shared, STAGING_ACKNOWLEDGED_SHARED_WABA_ID: "10002" }), /STAGING_ACKNOWLEDGED_SHARED_WABA_ID/);
  assert.throws(() => readEnv({ ...shared, META_WHATSAPP_PHONE_NUMBER_ID: "20001" }), /META_WHATSAPP_PHONE_NUMBER_ID/);
});

test("staging isolation matrix covers 65,536 combinations", () => {
  const seed = readEnv({ ...source, APP_ENV: "staging" });
  let rows = 0;
  for (const APP_ENV of ["local", "test", "staging", "production"] as const satisfies readonly AppEnv[]) {
    for (let mockBits = 0; mockBits < 2 ** mocks.length; mockBits += 1) {
      const mockFlags = Object.fromEntries(mocks.map((field, index) => [field, Boolean(mockBits & 1 << index)]));
      for (let keyBits = 0; keyBits < 32; keyBits += 1) {
        for (const hasSecret of [false, true]) {
          for (const hasRecipients of [false, true]) {
            const env: RuntimeEnv = {
              ...seed, ...mockFlags, APP_ENV,
              PROVIDER_CERTIFICATION_ENVIRONMENT: APP_ENV === "staging" ? "staging-matrix" : APP_ENV,
              PAYSTACK_SECRET_KEY: keyBits & 1 ? "sk_live_fixture" : "sk_test_fixture",
              FLUTTERWAVE_SECRET_KEY: keyBits & 2 ? "FLWSECK-fixture" : "FLWSECK_TEST-fixture",
              KWIK_API_BASE_URL: keyBits & 4 ? "https://kwik-live.example.test" : undefined,
              LOGISTICS_PROVIDER: keyBits & 4 ? "kwik" : "sendbox",
              SENDBOX_API_BASE_URL: keyBits & 8 ? "https://live.sendbox.co" : "https://sandbox.staging.sendbox.co",
              DOJAH_API_BASE_URL: keyBits & 16 ? "https://api.dojah.io" : "https://sandbox.dojah.io",
              HOMES_ACCESS_SANDBOX_SECRET: hasSecret ? "synthetic-homes-secret" : undefined,
              STAGING_ALLOWED_RECIPIENT_PHONES: hasRecipients ? ["+2348000000001"] : undefined,
              MINIO_ENDPOINT: "https://stage-storage.example.test", MINIO_BUCKET: "stage-fixtures",
              META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10002", META_WHATSAPP_PHONE_NUMBER_ID: "20002",
            };
            const expected: string[] = [];
            if (APP_ENV !== "staging" && hasRecipients) expected.push("STAGING_ALLOWED_RECIPIENT_PHONES");
            if (APP_ENV === "production") {
              expected.push(...mocks.filter((field) => mockFlags[field]));
              if (hasSecret) expected.push("HOMES_ACCESS_SANDBOX_SECRET");
            }
            if (APP_ENV === "staging") {
              if (!hasRecipients) expected.push("STAGING_ALLOWED_RECIPIENT_PHONES");
              if (keyBits & 1) expected.push("PAYSTACK_SECRET_KEY");
              if (keyBits & 2) expected.push("FLUTTERWAVE_SECRET_KEY");
              if (!mockFlags.MOCK_LOGISTICS_PROVIDER && keyBits & 4) expected.push("KWIK_API_BASE_URL");
              if (!mockFlags.MOCK_LOGISTICS_PROVIDER && keyBits & 8) expected.push("SENDBOX_API_BASE_URL");
              if (!mockFlags.MOCK_NIN_PROVIDER && keyBits & 16) expected.push("DOJAH_API_BASE_URL");
            }
            assert.deepEqual([...validateEnvironmentIsolation(env)].sort(), expected.sort());
            rows += 1;
          }
        }
      }
    }
  }
  assert.equal(rows, 65_536);
});

test("staging mutation commands and production-only canaries refuse before provider calls", () => {
  const cwd = mkdtempSync(join(tmpdir(), "neo-stage-commands-"));
  const noNetwork = 'data:text/javascript,globalThis.fetch=()=>{process.stderr.write("UNEXPECTED_PROVIDER_CALL");process.exit(93)}';
  function run(script: string, args: string[], APP_ENV?: string) {
    return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--import", noNetwork,
      fileURLToPath(new URL(`../scripts/${script}.ts`, import.meta.url)), ...args], {
      cwd, encoding: "utf8", timeout: 8_000,
      env: { ...source, ...(APP_ENV !== undefined ? { APP_ENV } : {}), META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10001",
        META_WHATSAPP_PHONE_NUMBER_ID: "20002", META_WHATSAPP_ACCESS_TOKEN: "synthetic-unused-token",
        STAGING_ACKNOWLEDGED_SHARED_WABA_ID: "10001" },
    });
  }
  try {
    for (const APP_ENV of ["staging", "", undefined]) {
      for (const operation of ["--add-phone", "--request-sms", "--verify-sms"]) {
        const result = run("meta-whatsapp-homes-provision", ["--phone=+2348000000001", operation], APP_ENV);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /provisioning mutations are unavailable in staging/);
      }
    }
    for (const operation of ["--publish", "--catalog-only", "--replace-buyer-checkout", "--validate-buyer-checkout"]) {
      const result = run("meta-commerce-setup", [operation], "staging");
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /setup is unavailable in staging/);
    }
    const buyer = run("buyer-checkout-flow-canary", ["--confirm-flow-id=30001", "--confirm-recipient=+2348000000001", "--query=fictional"], "staging");
    const product = run("meta-product-card-canary", ["--confirm-live=staging-test", "--confirm-catalog-id=40001",
      "--confirm-retailer-id=fixture", "--confirm-seller=fixture", "--confirm-recipient=+2348000000001"], "staging");
    for (const result of [buyer, product]) {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /runs only inside the production deployment/);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
