import "./support/block-network";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { privateHomesRoute, readEnv, stagingPropertyAlertEvidence, stagingReminderPermission, validateEnvironmentIsolation, type AppEnv, type RuntimeEnv } from "../src/shared/env";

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

// Commands started here hold a made-up Meta token, so each one gets the network guard too.
const networkGuard = new URL("./support/block-network.ts", import.meta.url).href;
/** A refusal also exits with 1, so a command that is expected to fail must not have failed because of one. */
const offline = <T extends { stderr: string }>(result: T) => {
  assert.doesNotMatch(result.stderr, /network guard refused/);
  return result;
};

test("staging configuration is explicit and staging markers cannot fall through to local", () => {
  for (const APP_ENV of [undefined, "", "local", "test", "production"]) {
    assert.throws(() => readEnv({ ...source, APP_ENV }), /APP_ENV.*staging/);
    assert.throws(() => readEnv({ ...source, APP_ENV, UPLOAD_PROVIDER: "SYNTHETIC_UNSAFE_VALUE" }), (error: unknown) =>
      error instanceof Error && error.message.includes("UPLOAD_PROVIDER") && !error.message.includes("SYNTHETIC_UNSAFE_VALUE"));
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

test("the open-access switch is off unless set and is refused outside staging", () => {
  assert.equal(readEnv({ ...source, APP_ENV: "staging" }).STAGING_OPEN_ACCESS_ENABLED, false);
  assert.equal(readEnv({ ...source, APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: "true" }).STAGING_OPEN_ACCESS_ENABLED, true);
  for (const APP_ENV of ["local", "production"]) {
    assert.throws(() => readEnv({ DATABASE_URL: source.DATABASE_URL, APP_ENV, STAGING_OPEN_ACCESS_ENABLED: "true" }), /APP_ENV.*staging|STAGING_OPEN_ACCESS_ENABLED/);
  }
  const env = readEnv({ ...source, APP_ENV: "staging" });
  assert.ok(validateEnvironmentIsolation({ ...env, APP_ENV: "production", STAGING_OPEN_ACCESS_ENABLED: true }).includes("STAGING_OPEN_ACCESS_ENABLED"));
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
              META_WHATSAPP_ACCESS_TOKEN: "synthetic-matrix-token", META_CREDENTIAL_VERSION: "matrix-meta-1",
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
    return offline(spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--import", networkGuard, "--import", noNetwork,
      fileURLToPath(new URL(`../scripts/${script}.ts`, import.meta.url)), ...args], {
      cwd, encoding: "utf8", timeout: 8_000,
      env: { ...source, ...(APP_ENV !== undefined ? { APP_ENV } : {}), META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10001",
        META_WHATSAPP_PHONE_NUMBER_ID: "20002", META_WHATSAPP_ACCESS_TOKEN: "synthetic-unused-token",
        STAGING_ACKNOWLEDGED_SHARED_WABA_ID: "10001" },
    }));
  }
  try {
    for (const APP_ENV of ["staging", "", undefined]) {
      for (const script of ["meta-whatsapp-profile-image", "meta-whatsapp-profile-website"]) {
        const result = run(script, [], APP_ENV);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /profile changes are unavailable in staging/);
      }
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


function stagingRoutes() {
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
  const staging = {
    ...source, APP_ENV: "staging", MOCK_WHATSAPP_PROVIDER: "false", META_APP_SECRET: "synthetic-meta-app",
    META_WHATSAPP_ACCESS_TOKEN: "synthetic-meta-legacy", META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic-meta-verify",
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10002", META_WHATSAPP_PHONE_NUMBER_ID: "20002", META_CREDENTIAL_VERSION: "fixture-rotation-1",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify(routes),
  };
  const withToken = { ...staging, WHATSAPP_ROUTE_ACCESS_TOKENS: JSON.stringify({ "homes-fixture": "synthetic-homes-route-token" }) };
  return { routes, staging, withToken };
}

test("staging reminders require a private route and exact no-charge evidence", () => {
  const { withToken } = stagingRoutes();
  const settings = { ...withToken, STAGING_PRIVATE_TURNS_ENABLED: "true", CLOSED_BETA_PHONE_NUMBERS: source.STAGING_ALLOWED_RECIPIENT_PHONES };
  const evidence = { routeId: "commerce-primary", accountId: "10002", phoneNumberId: "20002",
    verifiedAt: "2026-12-31T09:00:00Z", expiresAt: "2026-12-31T12:00:00Z" };
  const configured = { ...settings, STAGING_REMINDER_ZERO_CHARGE: JSON.stringify(evidence) };
  for (const change of [{ routeId: "homes-primary" }, { accountId: "other" }, { phoneNumberId: "other" },
    { verifiedAt: "yesterday" }, { verifiedAt: "2026-02-30T09:00:00Z" }, { verifiedAt: "2026-12-31Z" }, { expiresAt: evidence.verifiedAt }, { recipients: ["+2348000000002"] }]) {
    assert.throws(() => readEnv({ ...settings, STAGING_REMINDER_ZERO_CHARGE: JSON.stringify({ ...evidence, ...change }) }),
      /STAGING_REMINDER_ZERO_CHARGE/);
  }
  assert.throws(() => readEnv({ ...configured, STAGING_PRIVATE_TURNS_ENABLED: "false" }), /STAGING_REMINDER_ZERO_CHARGE/);
  const open = { ...configured, STAGING_OPEN_ACCESS_ENABLED: "true", STAGING_ALLOWED_RECIPIENT_PHONES: "", CLOSED_BETA_PHONE_NUMBERS: "" };
  assert.deepEqual(stagingReminderPermission(readEnv(open)), stagingReminderPermission(readEnv(configured)));
  const defaultRoute = { ...open, WHATSAPP_NUMBER_ROUTES: undefined, WHATSAPP_ROUTE_ACCESS_TOKENS: undefined };
  assert.deepEqual(stagingReminderPermission(readEnv(defaultRoute)), stagingReminderPermission(readEnv(open)));
  for (const change of [{ routeId: "other" }, { accountId: "other" }, { phoneNumberId: "other" }]) {
    assert.throws(() => readEnv({ ...defaultRoute, STAGING_REMINDER_ZERO_CHARGE: JSON.stringify({ ...evidence, ...change }) }),
      /STAGING_REMINDER_ZERO_CHARGE/);
  }
  assert.throws(() => readEnv({ ...defaultRoute, STAGING_PRIVATE_TURNS_ENABLED: "false" }), /STAGING_REMINDER_ZERO_CHARGE/);
  const disabled = stagingRoutes().routes.map(route => ({ ...route, enabled: false }));
  assert.equal(stagingReminderPermission({ ...readEnv(defaultRoute), WHATSAPP_NUMBER_ROUTES: JSON.stringify(disabled) }), undefined);
  assert.deepEqual(stagingReminderPermission(readEnv(configured))?.zeroCharge, {
    use: "due_reminder_service_message", routeId: evidence.routeId, addressId: evidence.phoneNumberId,
    accountId: evidence.accountId, verifiedAt: evidence.verifiedAt, expiresAt: evidence.expiresAt,
  });
});

test("apartment alert evidence names the exact private route and Homes tenant, and grants nothing else", () => {
  const { routes, withToken } = stagingRoutes();
  const mapping = { routeId: "commerce-primary", tenantId: "neo", homesTenantId: "homes-test", accountId: "10002", addressId: "20002" };
  const base = { ...withToken, STAGING_PRIVATE_TURNS_ENABLED: "true", CLOSED_BETA_PHONE_NUMBERS: source.STAGING_ALLOWED_RECIPIENT_PHONES,
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([routes[0], { ...routes[1], tenantId: mapping.homesTenantId }]),
    STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify(mapping) };
  const evidence = { routeId: "commerce-primary", accountId: "10002", phoneNumberId: "20002", homesTenantId: "homes-test",
    verifiedAt: "2026-12-31T09:00:00Z", expiresAt: "2026-12-31T12:00:00Z" };
  const configured = readEnv({ ...base, STAGING_PROPERTY_ALERT_ZERO_CHARGE: JSON.stringify(evidence) });
  assert.equal(stagingPropertyAlertEvidence(configured)?.homesTenantId, "homes-test");
  assert.equal(stagingReminderPermission(configured), undefined);
  assert.equal(stagingPropertyAlertEvidence(readEnv(base)), undefined);
  for (const change of [{ routeId: "homes-primary" }, { accountId: "other" }, { phoneNumberId: "other" }, { homesTenantId: "other" },
    { verifiedAt: "yesterday" }, { expiresAt: evidence.verifiedAt }, { expiresAt: "2027-01-07T09:00:01Z" }, { extra: true }]) {
    assert.throws(() => readEnv({ ...base, STAGING_PROPERTY_ALERT_ZERO_CHARGE: JSON.stringify({ ...evidence, ...change }) }),
      /STAGING_PROPERTY_ALERT_ZERO_CHARGE/);
  }
  assert.throws(() => readEnv({ ...base, STAGING_PRIVATE_HOMES_ROUTE: "", STAGING_PROPERTY_ALERT_ZERO_CHARGE: JSON.stringify(evidence) }),
    /STAGING_PROPERTY_ALERT_ZERO_CHARGE/);
});

test("private Homes watches require the approved staging pair", () => {
  const { routes, withToken } = stagingRoutes();
  const mapping = { routeId: "commerce-primary", tenantId: "neo", homesTenantId: "homes-test", accountId: "10002", addressId: "20002" };
  const privateEnv = { ...withToken, STAGING_PRIVATE_TURNS_ENABLED: "true", CLOSED_BETA_PHONE_NUMBERS: source.STAGING_ALLOWED_RECIPIENT_PHONES,
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([routes[0], { ...routes[1], tenantId: mapping.homesTenantId }]) };
  const open = { ...privateEnv, STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify(mapping), STAGING_OPEN_ACCESS_ENABLED: "true", STAGING_ALLOWED_RECIPIENT_PHONES: "", CLOSED_BETA_PHONE_NUMBERS: "" };
  assert.deepEqual(privateHomesRoute(readEnv(open)), privateHomesRoute(readEnv({ ...privateEnv, STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify(mapping) })));
  assert.deepEqual(privateHomesRoute(readEnv({ ...privateEnv, STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify(mapping) })),
    { ...mapping, provider: "meta" });
  for (const invalid of ["bad", "null", ...[{ ...mapping, routeId: "homes-primary" }, { ...mapping, tenantId: "other" },
    { ...mapping, accountId: "other" }, { ...mapping, addressId: "other" }, { ...mapping, homesTenantId: "other" }, { ...mapping, extra: true }].map(value => JSON.stringify(value))]) {
    assert.throws(() => readEnv({ ...privateEnv, STAGING_PRIVATE_HOMES_ROUTE: invalid }), /STAGING_PRIVATE_HOMES_ROUTE/);
  }
  assert.throws(() => readEnv({ ...privateEnv, STAGING_PRIVATE_TURNS_ENABLED: "false",
    STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify(mapping) }), /STAGING_PRIVATE_HOMES_ROUTE/);
  assert.throws(() => readEnv({ ...privateEnv, STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify(mapping),
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([routes[0], { ...routes[1], tenantId: mapping.homesTenantId, enabled: false }]) }),
    /STAGING_PRIVATE_HOMES_ROUTE/);
});

test("staging startup refuses a missing enabled route token before PostgreSQL opens", () => {
  const { routes, staging, withToken } = stagingRoutes();
  assert.doesNotThrow(() => readEnv(withToken));
  assert.throws(() => readEnv({ ...withToken, WHATSAPP_NUMBER_ROUTES: JSON.stringify(
    routes.map((route) => ({ ...route, credentialVersion: "sk_test_synthetic_version" })),
  ) }), /WHATSAPP_NUMBER_ROUTES/);
  assert.throws(() => readEnv({ ...withToken, META_CREDENTIAL_VERSION: "fixture-rotation-2" }), /WHATSAPP_NUMBER_ROUTES/);
  const supplied = readEnv(withToken);
  assert.deepEqual(validateEnvironmentIsolation({ ...supplied, WHATSAPP_ROUTE_ACCESS_TOKENS: undefined }), ["WHATSAPP_ROUTE_ACCESS_TOKENS"]);
  const cwd = mkdtempSync(join(tmpdir(), "neo-staging-startup-"));
  // Not process.exit(): Node 24 can hang there for ever (nodejs/node#64274), which failed this test at random.
  const postgresTrap = 'data:text/javascript,' + encodeURIComponent(
    'import {Worker} from "node:worker_threads"; const post = Worker.prototype.postMessage; Worker.prototype.postMessage = function(message, ...args) { if (message?.operation === "init" && message.databaseUrl) { process.stderr.write("UNEXPECTED_POSTGRES"); process.kill(process.pid, "SIGKILL"); } return post.call(this, message, ...args); };',
  );
  try {
    const start = (env: typeof staging) => offline(spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--import", networkGuard, "--import", postgresTrap,
      fileURLToPath(new URL("../src/entry/dev-server.ts", import.meta.url))], { cwd, env, encoding: "utf8", timeout: 30_000 }));
    const invalid = start(staging);
    assert.equal(invalid.error, undefined, `the refused start did not end: ${invalid.stderr}`);
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.match(invalid.stderr, /WHATSAPP_ROUTE_ACCESS_TOKENS/);
    assert.doesNotMatch(invalid.stderr, /UNEXPECTED_POSTGRES/);
    // Node prints this line when it ends the process itself, the way that can hang.
    assert.doesNotMatch(invalid.stderr, /^Node\.js v/m);
    const badDirectory = start({ ...withToken, WHATSAPP_NUMBER_ROUTES: JSON.stringify(routes.map((route) => ({
      ...route, routeId: "sensitive-fixture-repeated-route",
    }))) });
    assert.equal(badDirectory.status, 1, badDirectory.stderr);
    assert.match(badDirectory.stderr, /WHATSAPP_NUMBER_ROUTES/);
    assert.doesNotMatch(badDirectory.stderr, /UNEXPECTED_POSTGRES|sensitive-fixture-repeated-route/);
    const valid = start(withToken);
    assert.equal(valid.error, undefined, `the trapped start did not end: ${valid.stderr}`);
    assert.equal(valid.signal, "SIGKILL", valid.stderr);
    assert.match(valid.stderr, /UNEXPECTED_POSTGRES/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("private turns reject staging opt-ins even when APP_ENV is missing", () => {
  for (const value of ["1", " YES "]) {
    assert.throws(() => readEnv({ STAGING_PRIVATE_TURNS_ENABLED: value }), /APP_ENV must be explicitly set to staging/);
  }
});

for (const flag of ["STAGING_SAVED_REQUESTS_ENABLED", "STAGING_PRIVATE_TURNS_ENABLED"] as const) {
  test(`${flag} requires an explicit staging opt-in and supports open access`, () => {
    const stage = { ...source, APP_ENV: "staging", CLOSED_BETA_PHONE_NUMBERS: "+2348000000001" };
    assert.equal(readEnv(stage)[flag], false);
    const enabled = { ...stage, [flag]: "true" };
    assert.equal(readEnv(enabled)[flag], true);
    assert.equal(readEnv({ ...enabled, STAGING_OPEN_ACCESS_ENABLED: "true", CLOSED_BETA_PHONE_NUMBERS: "", STAGING_ALLOWED_RECIPIENT_PHONES: "" })[flag], true);
    assert.throws(() => readEnv({ ...enabled, CLOSED_BETA_PHONE_NUMBERS: "+2348000000002" }), new RegExp(flag));
    for (const APP_ENV of ["local", "test", "production"]) {
      assert.throws(() => readEnv({ APP_ENV, [flag]: "true" }), /staging/i);
    }
  });
}

test("only the approved staging buyer can use private saves on an enabled commerce route", async () => {
  const { stagingSaveAllowed } = await import("../src/shared/provider-runtime");
  const env = readEnv({ ...source, APP_ENV: "staging", STAGING_SAVED_REQUESTS_ENABLED: "true",
    CLOSED_BETA_PHONE_NUMBERS: "+2348000000001,+2348000000002",
    STAGING_ALLOWED_RECIPIENT_PHONES: "+2348000000001,+2348000000003" });
  const route = { environment: "staging", domain: "commerce", enabled: true };
  assert.equal(stagingSaveAllowed(env, route, "2348000000001"), true);
  for (const phone of ["+2348000000002", "+2348000000003", "invalid"]) {
    assert.equal(stagingSaveAllowed(env, route, phone), false);
  }
  for (const other of [undefined, { ...route, environment: "production" }, { ...route, domain: "homes" }, { ...route, enabled: false }]) {
    assert.equal(stagingSaveAllowed(env, other, "+2348000000001"), false);
  }
});

test("open staging combines shopping and sandbox writes without enrolment", () => {
  const open = { ...source, APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: "true",
    STAGING_SAVED_REQUESTS_ENABLED: "true", STAGING_ALLOWED_RECIPIENT_PHONES: undefined,
    AUTOMATED_COMMERCE_WRITES_ENABLED: "true", CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
    PAYSTACK_SECRET_KEY: "sk_test_synthetic" };
  assert.equal(readEnv(open).WHATSAPP_DELIVERY_MODE, "outbox");
  const selling = { ...open, STAGING_PERSONAL_ITEMS_ENABLED: "true", PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348000000011" };
  assert.equal(readEnv(selling).STAGING_PERSONAL_ITEMS_ENABLED, true);
  assert.throws(() => readEnv({ ...selling, PUBLIC_WHATSAPP_PHONE_NUMBER: "" }), /PUBLIC_WHATSAPP_PHONE_NUMBER/);
  assert.throws(() => readEnv({ ...open, AUTOMATED_COMMERCE_WRITES_ENABLED: "false", CLOSED_BETA_PROVIDER_WRITES_ENABLED: "false", WHATSAPP_DELIVERY_MODE: "direct" }), /WHATSAPP_DELIVERY_MODE/);
  assert.equal(readEnv({ ...open, STAGING_ALLOWED_RECIPIENT_PHONES: "" }).STAGING_SAVED_REQUESTS_ENABLED, true);
  assert.throws(() => readEnv({ ...open, APP_ENV: "production" }), /staging/i);
  assert.throws(() => readEnv({ ...open, STAGING_ALLOWED_RECIPIENT_PHONES: "bad" }), /STAGING_ALLOWED_RECIPIENT_PHONES/);
  assert.throws(() => readEnv({ ...open, CLOSED_BETA_REAL_MONEY_ENABLED: "true" }), /REAL_MONEY/);
});
