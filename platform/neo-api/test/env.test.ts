import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closedBetaInviteUrl } from "../src/shared/closed-beta";
import { apiUrl, applicationUrl, docsUrl, effectiveLogisticsDeliveryMode, EnvError, envSourceFromDotEnv, isFullyMocked, parseDotEnv, readEnv as readRuntimeEnv } from "../src/shared/env";

const TEST_DATABASE_URL = "postgresql://neo:neo@localhost:5432/neo_test";

function readEnv(source: Record<string, string | undefined> = {}) {
  return readRuntimeEnv({ DATABASE_URL: TEST_DATABASE_URL, ...source });
}

test("defaults local development to mock providers", () => {
  const env = readEnv({});

  assert.equal(env.APP_ENV, "local");
  assert.equal(env.APP_URL, "http://localhost:3000");
  assert.equal(env.PUBLIC_SITE_URL, "http://localhost:3000");
  assert.equal(env.API_URL, "http://localhost:3000");
  assert.equal(env.DOCS_URL, "http://localhost:3000");
  assert.equal(env.DATABASE_URL, TEST_DATABASE_URL);
  assert.equal(env.RUN_LIVE_INTEGRATION_TESTS, false);
  assert.equal(env.COMMERCE_WHATSAPP_ENABLED, true);
  assert.equal(env.WEB_LOOKUP_ENABLED, false);
  assert.equal(env.COMMERCE_OPEN_BETA_ENABLED, false);
  assert.equal(env.PAYOUT_TRANSFERS_ENABLED, false);
  assert.equal(env.PAYMENT_REFUNDS_ENABLED, false);
  assert.equal(env.ASSISTANT_DIALOGUE_POLICY_ENABLED, true);
  assert.equal(env.ASSISTANT_GROUNDED_RESPONSE_ENABLED, false);
  assert.equal(env.WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED, false);
  assert.equal(env.SELLER_CATALOG_IMPORT_ENABLED, false);
  assert.equal(env.COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED, false);
  assert.equal(env.COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED, false);
  assert.equal(env.PRIVACY_FULFILMENT_V2_ENFORCED, true);
  assert.equal(env.PRIVACY_FULFILMENT_EXECUTION_ENABLED, false);
  assert.deepEqual(env.WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS, []);
  assert.equal(isFullyMocked(env), true);
});

test("Commerce open beta is explicit and default-off", () => {
  assert.equal(readEnv({ COMMERCE_OPEN_BETA_ENABLED: "true" }).COMMERCE_OPEN_BETA_ENABLED, true);
  assert.equal(readEnv({}).COMMERCE_OPEN_BETA_ENABLED, false);
});

test("WhatsApp Commerce switch defaults on and web lookup defaults off", () => {
  assert.equal(readEnv({}).COMMERCE_WHATSAPP_ENABLED, true);
  assert.equal(readEnv({ COMMERCE_WHATSAPP_ENABLED: "false" }).COMMERCE_WHATSAPP_ENABLED, false);
  assert.equal(readEnv({ COMMERCE_WHATSAPP_ENABLED: "true" }).COMMERCE_WHATSAPP_ENABLED, true);
  assert.equal(readEnv({}).WEB_LOOKUP_ENABLED, false);
  assert.equal(readEnv({ WEB_LOOKUP_ENABLED: "true" }).WEB_LOOKUP_ENABLED, true);
});

test("external supply routing and comparison are explicit, default-off, and ordered", () => {
  assert.equal(readEnv({ COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED: "true" }).COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED, true);
  assert.equal(readEnv({
    COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED: "true",
    COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED: "true",
  }).COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED, true);
  assert.throws(
    () => readEnv({ COMMERCE_EXTERNAL_SUPPLY_COMPARISON_ENABLED: "true" }),
    (error) => error instanceof EnvError && error.message.includes("requires COMMERCE_EXTERNAL_SUPPLY_ROUTING_ENABLED"),
  );
});

test("production Commerce open beta requires the public Commerce number", () => {
  assert.throws(
    () => readEnv({ ...productionEnv(), COMMERCE_OPEN_BETA_ENABLED: "true" }),
    (error) => error instanceof EnvError && error.message.includes("COMMERCE_OPEN_BETA_ENABLED requires PUBLIC_WHATSAPP_PHONE_NUMBER"),
  );
  assert.equal(readEnv({
    ...productionEnv(),
    COMMERCE_OPEN_BETA_ENABLED: "true",
    PUBLIC_WHATSAPP_PHONE_NUMBER: "+2347041074812",
  }).COMMERCE_OPEN_BETA_ENABLED, true);
});

test("keeps the privacy terminal-state guard mandatory and destructive execution independently default-off", () => {
  assert.equal(readEnv({ PRIVACY_FULFILMENT_V2_ENFORCED: "true" }).PRIVACY_FULFILMENT_V2_ENFORCED, true);
  assert.throws(
    () => readEnv({ PRIVACY_FULFILMENT_V2_ENFORCED: "false" }),
    (error) => error instanceof EnvError && error.message.includes("cannot be disabled"),
  );
  assert.equal(readEnv({ PRIVACY_FULFILMENT_EXECUTION_ENABLED: "true" }).PRIVACY_FULFILMENT_EXECUTION_ENABLED, true);
});

test("keeps the semantic dialogue policy behind an independent rollback flag", () => {
  assert.equal(readEnv({ ASSISTANT_DIALOGUE_POLICY_ENABLED: "true" }).ASSISTANT_DIALOGUE_POLICY_ENABLED, true);
  assert.equal(readEnv({ ASSISTANT_DIALOGUE_POLICY_ENABLED: "false" }).ASSISTANT_DIALOGUE_POLICY_ENABLED, false);
});

test("keeps the grounded response composer behind an independent feature flag", () => {
  assert.equal(readEnv({ ASSISTANT_GROUNDED_RESPONSE_ENABLED: "true" }).ASSISTANT_GROUNDED_RESPONSE_ENABLED, true);
});

test("requires authenticated tokens whenever the delivery-address Flow is configured", () => {
  assert.throws(
    () => readEnv({ META_WHATSAPP_ADDRESS_FLOW_ID: "published-address-flow" }),
    (error) => error instanceof EnvError && error.message.includes("META_WHATSAPP_ADDRESS_FLOW_ID requires AUTH_SESSION_SECRET"),
  );
  assert.equal(
    readEnv({ META_WHATSAPP_ADDRESS_FLOW_ID: "published-address-flow", AUTH_SESSION_SECRET: "address-flow-signing-secret" }).META_WHATSAPP_ADDRESS_FLOW_ID,
    "published-address-flow",
  );
});

test("requires authenticated tokens whenever the payment-method Flow is configured", () => {
  assert.throws(
    () => readEnv({ META_WHATSAPP_PAYMENT_FLOW_ID: "published-payment-flow" }),
    (error) => error instanceof EnvError && error.message.includes("META_WHATSAPP_PAYMENT_FLOW_ID requires AUTH_SESSION_SECRET"),
  );
  assert.equal(
    readEnv({ META_WHATSAPP_PAYMENT_FLOW_ID: "published-payment-flow", AUTH_SESSION_SECRET: "payment-flow-signing-secret" }).META_WHATSAPP_PAYMENT_FLOW_ID,
    "published-payment-flow",
  );
});

test("keeps buyer checkout Flow disabled by default and requires its signed encrypted endpoint configuration", () => {
  assert.throws(
    () => readEnv({ WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED: "true" }),
    (error) => error instanceof EnvError
      && error.message.includes("META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID")
      && error.message.includes("META_WHATSAPP_FLOW_PRIVATE_KEY")
      && error.message.includes("META_APP_SECRET")
      && error.message.includes("AUTH_SESSION_SECRET"),
  );
  const env = readEnv({
    WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED: "true",
    META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID: "published-buyer-checkout-flow",
    META_WHATSAPP_FLOW_PRIVATE_KEY: "test-private-key",
    META_APP_SECRET: "test-meta-secret",
    AUTH_SESSION_SECRET: "buyer-checkout-signing-secret",
  });
  assert.equal(env.WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED, true);
  assert.equal(env.META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID, "published-buyer-checkout-flow");
});

test("keeps seller catalog import disabled by default and requires protected Meta Embedded Signup configuration", () => {
  assert.throws(
    () => readEnv({ SELLER_CATALOG_IMPORT_ENABLED: "true" }),
    (error) => error instanceof EnvError
      && error.message.includes("META_APP_ID")
      && error.message.includes("META_APP_SECRET")
      && error.message.includes("META_EMBEDDED_SIGNUP_CONFIG_ID")
      && error.message.includes("AUTH_SESSION_SECRET"),
  );
  const env = readEnv({
    SELLER_CATALOG_IMPORT_ENABLED: "true",
    META_APP_ID: "meta-app",
    META_APP_SECRET: "meta-secret",
    META_EMBEDDED_SIGNUP_CONFIG_ID: "embedded-signup",
    AUTH_SESSION_SECRET: "catalog-token-encryption-secret",
  });
  assert.equal(env.SELLER_CATALOG_IMPORT_ENABLED, true);
  assert.equal(env.META_EMBEDDED_SIGNUP_CONFIG_ID, "embedded-signup");
});

test("decodes single-line base64 Flow private keys for production secret stores", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nYWJj\n-----END PRIVATE KEY-----\n";
  assert.equal(
    readEnv({ META_WHATSAPP_FLOW_PRIVATE_KEY: `base64:${Buffer.from(pem).toString("base64")}` }).META_WHATSAPP_FLOW_PRIVATE_KEY,
    pem,
  );
  assert.throws(
    () => readEnv({ META_WHATSAPP_FLOW_PRIVATE_KEY: "base64:not-a-private-key" }),
    /base64 value is invalid/i,
  );
});

test("buyer checkout Flow image hosts accept bounded hostnames and reject URLs or wildcards", () => {
  assert.deepEqual(
    readEnv({ WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS: "cdn.withneo.app, images.example.com,cdn.withneo.app" }).WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS,
    ["cdn.withneo.app", "images.example.com"],
  );
  assert.throws(() => readEnv({ WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS: "https://cdn.withneo.app" }), /hostnames only/i);
  assert.throws(() => readEnv({ WHATSAPP_FLOW_IMAGE_ALLOWED_HOSTS: "*.withneo.app" }), /hostnames only/i);
});

test("accepts an immutable application release label for replay evidence", () => {
  assert.equal(readEnv({ APPLICATION_RELEASE: "neo-app@0.1.0-abc123" }).APPLICATION_RELEASE, "neo-app@0.1.0-abc123");
  const imageDigest = `sha256:${"a".repeat(64)}`;
  assert.equal(readEnv({ APPLICATION_IMAGE_DIGEST: imageDigest }).APPLICATION_IMAGE_DIGEST, imageDigest);
  assert.throws(
    () => readEnv({ APPLICATION_RELEASE: "Bearer secret" }),
    (error) => error instanceof EnvError && error.message.includes("APPLICATION_RELEASE"),
  );
  assert.throws(
    () => readEnv({ APPLICATION_IMAGE_DIGEST: "sha256:not-immutable" }),
    (error) => error instanceof EnvError && error.message.includes("APPLICATION_IMAGE_DIGEST"),
  );
});

test("allows the refund switch only behind runtime certification evidence", () => {
  assert.equal(readEnv({ APP_ENV: "test", PAYMENT_REFUNDS_ENABLED: "true" }).PAYMENT_REFUNDS_ENABLED, true);
  assert.equal(readEnv({ ...productionEnv(), PAYMENT_REFUNDS_ENABLED: "true" }).PAYMENT_REFUNDS_ENABLED, true);
});

test("keeps payout transfer execution behind an independent kill switch", () => {
  assert.equal(readEnv({ APP_ENV: "test", PAYOUT_TRANSFERS_ENABLED: "true" }).PAYOUT_TRANSFERS_ENABLED, true);
  assert.throws(
    () => readEnv({ ...productionEnv(), PAYOUT_TRANSFERS_ENABLED: "true" }),
    (error) => error instanceof EnvError && error.message.includes("PAYOUT_TRANSFERS_ENABLED requires the closed-beta provider boundary"),
  );
});

test("parses dotenv files without exposing comments as values", () => {
  const source = parseDotEnv(`
    # local values
    export APP_URL="http://localhost:4000"
    PUBLIC_SITE_URL=https://shop.withneo.app # safe public url
    AI_DRAFT_MODEL='openrouter/free'
  `);

  assert.equal(source.APP_URL, "http://localhost:4000");
  assert.equal(source.PUBLIC_SITE_URL, "https://shop.withneo.app");
  assert.equal(source.AI_DRAFT_MODEL, "openrouter/free");
});

test("validates non-secret WhatsApp display numbers and secret route credential maps", () => {
  const env = readEnv({
    META_WHATSAPP_DISPLAY_PHONE_NUMBER: "+2348012345678",
    WHATSAPP_ROUTE_ACCESS_TOKENS: JSON.stringify({ "homes-meta-primary": "secret-token" }),
  });
  assert.equal(env.META_WHATSAPP_DISPLAY_PHONE_NUMBER, "+2348012345678");
  assert.equal(env.WHATSAPP_ROUTE_ACCESS_TOKENS, JSON.stringify({ "homes-meta-primary": "secret-token" }));
  assert.throws(() => readEnv({ META_WHATSAPP_DISPLAY_PHONE_NUMBER: "08012345678" }),
    (error) => error instanceof EnvError && error.message.includes("E.164"));
  assert.throws(() => readEnv({ WHATSAPP_ROUTE_ACCESS_TOKENS: JSON.stringify({ "Bad profile": "token" }) }),
    (error) => error instanceof EnvError && error.message.includes("WHATSAPP_ROUTE_ACCESS_TOKENS"));
});

test("loads dotenv files while keeping shell env precedence", () => {
  const dir = mkdtempSync(join(tmpdir(), "neo-env-"));
  const envFile = join(dir, ".env");

  try {
    writeFileSync(
      envFile,
      [
        "APP_ENV=production",
        "APP_URL=https://from-file.example",
        "DATABASE_URL=file:./data/from-file.sqlite",
        "API_URL=https://api.from-file.example",
      ].join("\n"),
    );

    const source = envSourceFromDotEnv(envFile, { APP_URL: "https://from-shell.example" });

    assert.equal(source.APP_ENV, "production");
    assert.equal(source.APP_URL, "https://from-shell.example");
    assert.equal(source.API_URL, "https://api.from-file.example");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects invalid booleans with clear errors", () => {
  assert.throws(
    () => readEnv({ MOCK_PAYMENT_PROVIDER: "sometimes" }),
    (error) => error instanceof EnvError && error.message.includes("MOCK_PAYMENT_PROVIDER must be true or false."),
  );
});

test("production automated commerce writes require every provider boundary to use the outbox", () => {
  assert.throws(
    () => readEnv({ ...productionEnv(), AUTOMATED_COMMERCE_WRITES_ENABLED: "true", WHATSAPP_DELIVERY_MODE: "direct" }),
    (error) => error instanceof EnvError && error.message.includes("AUTOMATED_COMMERCE_WRITES_ENABLED requires outbox delivery"),
  );
  const env = readEnv({ ...productionEnv(), AUTOMATED_COMMERCE_WRITES_ENABLED: "true" });
  assert.equal(env.AUTOMATED_COMMERCE_WRITES_ENABLED, true);
  assert.equal(env.PROCESS_ROLE, "all");
  assert.equal(env.WHATSAPP_DELIVERY_MODE, "outbox");
  assert.equal(env.PAYMENT_DELIVERY_MODE, "outbox");
  assert.equal(env.LOGISTICS_DELIVERY_MODE, "outbox");
});

test("a deployed server books couriers through the queue, also with automated writes off and direct delivery set", () => {
  const env = readEnv({ ...productionEnv(), AUTOMATED_COMMERCE_WRITES_ENABLED: "false", LOGISTICS_DELIVERY_MODE: "direct" });
  assert.equal(effectiveLogisticsDeliveryMode(env), "outbox");
  assert.equal(effectiveLogisticsDeliveryMode({ ...env, APP_ENV: "staging" }), "outbox");
  assert.equal(effectiveLogisticsDeliveryMode(readEnv({ LOGISTICS_DELIVERY_MODE: "direct" })), "direct");
});

test("production closed beta permits test refunds and explicit sandbox payout and courier workflows", () => {
  const env = readEnv({
    ...productionEnv(),
    AUTOMATED_COMMERCE_WRITES_ENABLED: "true",
    CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
    CLOSED_BETA_PHONE_NUMBERS: "+2348000000001,+2348000000001",
    CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED: "true",
    CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED: "true",
    PAYOUT_TRANSFERS_ENABLED: "true",
    PAYMENT_REFUNDS_ENABLED: "true",
    PAYOUT_CREDENTIAL_VERSION: "sandbox-payout-2026-07-a",
  });
  assert.deepEqual(env.CLOSED_BETA_PHONE_NUMBERS, ["+2348000000001"]);
  assert.equal(env.CLOSED_BETA_SANDBOX_LOGISTICS_ENABLED, true);
  assert.equal(env.CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED, true);
  assert.equal(env.PAYOUT_TRANSFERS_ENABLED, true);
  assert.equal(env.PAYMENT_REFUNDS_ENABLED, true);

  assert.throws(
    () => readEnv({ ...productionEnv(), AUTOMATED_COMMERCE_WRITES_ENABLED: "true", CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true", CLOSED_BETA_PHONE_NUMBERS: "+2348000000001", PAYOUT_TRANSFERS_ENABLED: "true", PAYOUT_CREDENTIAL_VERSION: "sandbox-payout-2026-07-a" }),
    (error) => error instanceof EnvError && error.message.includes("either CLOSED_BETA_REAL_MONEY_ENABLED=true or CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED=true"),
  );
  assert.throws(
    () => readEnv({ ...productionEnv(), AUTOMATED_COMMERCE_WRITES_ENABLED: "true", CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true", CLOSED_BETA_PHONE_NUMBERS: "+2348000000001", PAYSTACK_SECRET_KEY: "sk_live_not-allowed" }),
    (error) => error instanceof EnvError && error.message.includes("requires a Paystack test key"),
  );
});

test("production closed beta allows an explicitly funded real-money Paystack payout lane", () => {
  const env = readEnv({
    ...productionEnv(),
    PAYSTACK_SECRET_KEY: "sk_live_real-money-beta",
    AUTOMATED_COMMERCE_WRITES_ENABLED: "true",
    CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
    CLOSED_BETA_REAL_MONEY_ENABLED: "true",
    CLOSED_BETA_PHONE_NUMBERS: "+2348000000001",
    PAYOUT_TRANSFERS_ENABLED: "true",
    PAYOUT_PROVIDER: "paystack",
    PAYOUT_CREDENTIAL_VERSION: "paystack-payout-2026-07-a",
  });
  assert.equal(env.CLOSED_BETA_REAL_MONEY_ENABLED, true);
  assert.equal(env.PAYOUT_TRANSFERS_ENABLED, true);
  assert.throws(
    () => readEnv({ ...productionEnv(), PAYSTACK_SECRET_KEY: "sk_live_real-money-beta", AUTOMATED_COMMERCE_WRITES_ENABLED: "true", CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true", CLOSED_BETA_REAL_MONEY_ENABLED: "true", CLOSED_BETA_PHONE_NUMBERS: "+2348000000001", CLOSED_BETA_SANDBOX_PAYOUTS_ENABLED: "true" }),
    (error) => error instanceof EnvError && error.message.includes("Real-money beta cannot enable sandbox"),
  );
});

test("production closed beta accepts a private share-link instead of a phone allowlist", () => {
  const env = readEnv({
    ...productionEnv(),
    AUTOMATED_COMMERCE_WRITES_ENABLED: "true",
    CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
    CLOSED_BETA_INVITE_TOKEN: "invite_token_12345678901234567890",
    PUBLIC_WHATSAPP_PHONE_NUMBER: "+2347041074812",
  });
  assert.deepEqual(env.CLOSED_BETA_PHONE_NUMBERS, []);
  assert.equal(env.CLOSED_BETA_INVITE_TOKEN, "invite_token_12345678901234567890");
  assert.equal(env.PUBLIC_WHATSAPP_PHONE_NUMBER, "+2347041074812");
  const inviteUrl = new URL(closedBetaInviteUrl(env)!);
  assert.equal(inviteUrl.hostname, "wa.me");
  assert.equal(inviteUrl.pathname, "/2347041074812");
  assert.equal(inviteUrl.searchParams.get("text"), "Hi Neo. Beta access: invite_token_12345678901234567890");

  assert.throws(
    () => readEnv({ ...productionEnv(), AUTOMATED_COMMERCE_WRITES_ENABLED: "true", CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true", CLOSED_BETA_INVITE_TOKEN: "short", PUBLIC_WHATSAPP_PHONE_NUMBER: "+2347041074812" }),
    (error) => error instanceof EnvError && error.message.includes("24-128 character URL-safe secret"),
  );
  assert.throws(
    () => readEnv({ ...productionEnv(), AUTOMATED_COMMERCE_WRITES_ENABLED: "true", CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true", CLOSED_BETA_INVITE_TOKEN: "invite_token_12345678901234567890" }),
    (error) => error instanceof EnvError && error.message.includes("requires PUBLIC_WHATSAPP_PHONE_NUMBER"),
  );
  const withoutInviteLink = readEnv({
    ...productionEnv(),
    AUTOMATED_COMMERCE_WRITES_ENABLED: "true",
    CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
    CLOSED_BETA_PHONE_NUMBERS: "+2348000000001",
    PUBLIC_WHATSAPP_PHONE_NUMBER: "+2347041074812",
  });
  assert.equal(withoutInviteLink.CLOSED_BETA_INVITE_TOKEN, undefined);
  assert.equal(withoutInviteLink.PUBLIC_WHATSAPP_PHONE_NUMBER, "+2347041074812");
});

test("process roles and provider delivery modes are validated", () => {
  assert.equal(readEnv({ APP_ENV: "test", PROCESS_ROLE: "worker", WHATSAPP_DELIVERY_MODE: "outbox" }).PROCESS_ROLE, "worker");
  assert.throws(() => readEnv({ APP_ENV: "test", PROCESS_ROLE: "sidecar" }), (error) => error instanceof EnvError && error.message.includes("PROCESS_ROLE"));
  assert.throws(() => readEnv({ APP_ENV: "test", PAYMENT_DELIVERY_MODE: "both" }), (error) => error instanceof EnvError && error.message.includes("PAYMENT_DELIVERY_MODE"));
});

test("worker lanes default to one and accept one to four", () => {
  assert.equal(readEnv().WORKER_LANES, 1);
  assert.equal(readEnv({ WORKER_LANES: "" }).WORKER_LANES, 1);
  assert.equal(readEnv({ WORKER_LANES: "3" }).WORKER_LANES, 3);
  for (const value of ["0", "5", "1.5", "-1", "many"]) {
    assert.throws(() => readEnv({ WORKER_LANES: value }), (error) => error instanceof EnvError && error.message.includes("WORKER_LANES must be a whole number between 1 and 4."));
  }
});

test("requires production app url and database url", () => {
  assert.throws(
    () =>
      readRuntimeEnv({
        APP_ENV: "production",
        MOCK_WHATSAPP_PROVIDER: "false",
        MOCK_PAYMENT_PROVIDER: "false",
        MOCK_LOGISTICS_PROVIDER: "false",
        MOCK_AI_PROVIDER: "false",
        MOCK_IDENTITY_PROVIDER: "false",
        MOCK_UPLOAD_PROVIDER: "false",
      }),
    (error) =>
      error instanceof EnvError &&
      error.message.includes("APP_URL is required when APP_ENV=production.") &&
      error.message.includes("DATABASE_URL is required and must point to Postgres.") &&
      error.message.includes("AUTH_SESSION_SECRET must be at least 32 characters when APP_ENV=production."),
  );
});

test("production requires a session secret of at least 32 characters", () => {
  const source = productionEnv();
  assert.throws(
    () => readEnv({ ...source, AUTH_SESSION_SECRET: "x".repeat(31) }),
    (error) => error instanceof EnvError && error.message.includes("AUTH_SESSION_SECRET must be at least 32 characters"),
  );
  assert.equal(readEnv({ ...source, AUTH_SESSION_SECRET: "x".repeat(32) }).AUTH_SESSION_SECRET?.length, 32);
});

test("trusted proxy hops default to disabled and require a non-negative integer", () => {
  assert.equal(readEnv().TRUSTED_PROXY_HOPS, 0);
  assert.equal(readEnv({ TRUSTED_PROXY_HOPS: "2" }).TRUSTED_PROXY_HOPS, 2);
  for (const value of ["-1", "1.5", "1e2", "true", "9007199254740992"]) {
    assert.throws(() => readEnv({ TRUSTED_PROXY_HOPS: value }),
      (error) => error instanceof EnvError && error.message.includes("TRUSTED_PROXY_HOPS must be a non-negative integer."));
  }
});

test("requires Postgres for every runtime and rejects SQLite", () => {
  assert.equal(readEnv({ DATABASE_URL: "postgresql://user:pass@localhost:5432/neo" }).DATABASE_URL, "postgresql://user:pass@localhost:5432/neo");
  assert.throws(
    () => readRuntimeEnv({ APP_ENV: "test", DATABASE_URL: "file::memory:" }),
    (error) => error instanceof EnvError && error.message.includes("SQLite is accepted only by the historical migration-source importer"),
  );
  assert.throws(
    () => readEnv({ ...productionEnv(), DATABASE_URL: "file:./data/neo-production.sqlite" }),
    (error) => error instanceof EnvError && error.message.includes("SQLite is accepted only by the historical migration-source importer"),
  );
});

test("uses the Postgres migration URL as the runtime fallback", () => {
  const env = readRuntimeEnv({
    POSTGRES_DATABASE_URL: "postgresql://user:pass@localhost:5432/neo",
  });

  assert.equal(env.DATABASE_URL, "postgresql://user:pass@localhost:5432/neo");
  assert.equal(env.POSTGRES_DATABASE_URL, "postgresql://user:pass@localhost:5432/neo");
});

test("normalizes separate public, app, API, and docs origins", () => {
  const env = readEnv({
    PUBLIC_SITE_URL: "https://shop.withneo.app/",
    APP_URL: "https://app.withneo.app/",
    API_URL: "https://api.withneo.app/",
    DOCS_URL: "https://docs.withneo.app/",
  });

  assert.equal(env.PUBLIC_SITE_URL, "https://shop.withneo.app");
  assert.equal(env.APP_URL, "https://app.withneo.app");
  assert.equal(env.API_URL, "https://api.withneo.app");
  assert.equal(env.DOCS_URL, "https://docs.withneo.app");
});

test("derives production service subdomains when a deployment keeps every origin on the public root", () => {
  const env = readEnv({
    ...productionEnv(),
    PUBLIC_SITE_URL: "https://neo.example",
    APP_URL: "https://neo.example",
    API_URL: "https://neo.example",
    DOCS_URL: "https://neo.example",
  });

  assert.equal(env.PUBLIC_SITE_URL, "https://neo.example");
  assert.equal(env.APP_URL, "https://neo.example");
  assert.equal(applicationUrl(env), "https://app.neo.example");
  assert.equal(apiUrl(env), "https://api.neo.example");
  assert.equal(docsUrl(env), "https://docs.neo.example");
});

test("rejects invalid specialized origins", () => {
  assert.throws(
    () => readEnv({ PUBLIC_SITE_URL: "not-a-url", API_URL: "also-not-a-url", DOCS_URL: "://bad" }),
    (error) =>
      error instanceof EnvError &&
      error.message.includes("PUBLIC_SITE_URL must be a valid URL when set.") &&
      error.message.includes("API_URL must be a valid URL when set.") &&
      error.message.includes("DOCS_URL must be a valid URL when set."),
  );
});

test("requires HTTPS for every .app runtime origin", () => {
  assert.throws(
    () => readEnv({ APP_URL: "http://shop.withneo.app" }),
    (error) => error instanceof EnvError && error.message.includes("APP_URL must use HTTPS for a .app hostname."),
  );
  assert.throws(
    () => readEnv({ NEO_HOMES_SITE_URL: "http://homes.withneo.app" }),
    (error) => error instanceof EnvError && error.message.includes("NEO_HOMES_SITE_URL must use HTTPS for a .app hostname."),
  );
});

test("rejects mock providers in production", () => {
  assert.throws(
    () =>
      readEnv({
        APP_ENV: "production",
        APP_URL: "https://neo.example",
        DATABASE_URL: "file:./data/neo-production.sqlite",
        MOCK_WHATSAPP_PROVIDER: "true",
        MOCK_PAYMENT_PROVIDER: "false",
        MOCK_LOGISTICS_PROVIDER: "false",
        MOCK_AI_PROVIDER: "false",
        MOCK_IDENTITY_PROVIDER: "false",
        MOCK_UPLOAD_PROVIDER: "false",
      }),
    (error) => error instanceof EnvError && error.message.includes("MOCK_WHATSAPP_PROVIDER must be false"),
  );
});

test("requires Meta WhatsApp secrets when WhatsApp mock mode is disabled", () => {
  assert.throws(
    () =>
      readEnv({
        MOCK_WHATSAPP_PROVIDER: "false",
      }),
    (error) =>
      error instanceof EnvError &&
      error.message.includes("MOCK_WHATSAPP_PROVIDER=false requires META_APP_SECRET.") &&
      error.message.includes("MOCK_WHATSAPP_PROVIDER=false requires META_WHATSAPP_ACCESS_TOKEN.") &&
      error.message.includes("MOCK_WHATSAPP_PROVIDER=false requires META_WHATSAPP_BUSINESS_ACCOUNT_ID.") &&
      error.message.includes("MOCK_WHATSAPP_PROVIDER=false requires META_WHATSAPP_PHONE_NUMBER_ID.") &&
      error.message.includes("MOCK_WHATSAPP_PROVIDER=false requires META_WHATSAPP_WEBHOOK_VERIFY_TOKEN."),
  );
});

test("requires the selected live payment provider settings", () => {
  assert.throws(
    () =>
      readEnv({
        MOCK_PAYMENT_PROVIDER: "false",
      }),
    (error) => error instanceof EnvError && error.message.includes("PAYMENT_PROVIDER=paystack requires PAYSTACK_SECRET_KEY."),
  );
  assert.throws(
    () => readEnv({ MOCK_PAYMENT_PROVIDER: "false", PAYMENT_PROVIDER: "flutterwave" }),
    (error) => error instanceof EnvError && error.message.includes("PAYMENT_PROVIDER=flutterwave requires FLUTTERWAVE_SECRET_KEY.") && error.message.includes("PAYMENT_PROVIDER=flutterwave requires FLUTTERWAVE_WEBHOOK_SECRET."),
  );
  assert.throws(
    () => readEnv({ MOCK_PAYMENT_PROVIDER: "false", PAYMENT_PROVIDER: "other" }),
    (error) => error instanceof EnvError && error.message.includes("PAYMENT_PROVIDER must be paystack or flutterwave.") && !error.message.includes("received other"),
  );
  assert.equal(readEnv({ MOCK_PAYMENT_PROVIDER: "false", PAYMENT_PROVIDER: "flutterwave", FLUTTERWAVE_SECRET_KEY: "flw-secret", FLUTTERWAVE_WEBHOOK_SECRET: "flw-webhook" }).PAYMENT_PROVIDER, "flutterwave");
});

test("requires identity and selected logistics provider settings when mocks are disabled", () => {
  assert.throws(() => readEnv({ MOCK_IDENTITY_PROVIDER: "false" }), (error) => error instanceof EnvError && error.message.includes("MOCK_IDENTITY_PROVIDER=false requires PAYSTACK_SECRET_KEY."));
  assert.throws(() => readEnv({ MOCK_LOGISTICS_PROVIDER: "false" }), (error) => error instanceof EnvError && error.message.includes("KWIK_API_BASE_URL") && error.message.includes("KWIK_CLIENT_ID") && error.message.includes("KWIK_CLIENT_SECRET") && error.message.includes("KWIK_WEBHOOK_SECRET"));
  assert.throws(() => readEnv({ MOCK_LOGISTICS_PROVIDER: "false", LOGISTICS_PROVIDER: "sendbox" }), (error) => error instanceof EnvError && error.message.includes("SENDBOX_API_BASE_URL") && error.message.includes("SENDBOX_API_KEY") && error.message.includes("SENDBOX_WEBHOOK_SECRET"));
  assert.throws(() => readEnv({ MOCK_LOGISTICS_PROVIDER: "false", LOGISTICS_PROVIDER: "other" }), (error) => error instanceof EnvError && error.message.includes("LOGISTICS_PROVIDER must be kwik, sendbox, or manual"));
  assert.equal(readEnv({ MOCK_LOGISTICS_PROVIDER: "false", LOGISTICS_PROVIDER: "sendbox", SENDBOX_API_BASE_URL: "https://sandbox.staging.sendbox.co", SENDBOX_API_KEY: "token", SENDBOX_WEBHOOK_SECRET: "secret" }).LOGISTICS_PROVIDER, "sendbox");
  assert.equal(readEnv({ MOCK_LOGISTICS_PROVIDER: "false", LOGISTICS_PROVIDER: "manual" }).LOGISTICS_PROVIDER, "manual");
});

test("requires the selected provider key when AI mock mode is disabled", () => {
  assert.throws(
    () =>
      readEnv({
        MOCK_AI_PROVIDER: "false",
      }),
    (error) => error instanceof EnvError && error.message.includes("AI_DRAFT_PROVIDER=openai requires OPENAI_API_KEY, AI_DRAFT_API_KEY or DEEPSEEK_API_KEY."),
  );

  assert.throws(
    () =>
      readEnv({
        MOCK_AI_PROVIDER: "false",
        AI_DRAFT_PROVIDER: "other",
        AI_DRAFT_API_KEY: "unsupported-provider-key",
      }),
    (error) => error instanceof EnvError && error.message.includes("AI_DRAFT_PROVIDER must be openai.") && !error.message.includes("received other"),
  );

  assert.equal(
    readEnv({
      MOCK_AI_PROVIDER: "false",
      AI_DRAFT_PROVIDER: "openai",
      OPENAI_API_KEY: "openai-test-key",
    }).AI_DRAFT_PROVIDER,
    "openai",
  );
});

test("requires MinIO settings when upload mock mode is disabled", () => {
  assert.throws(
    () =>
      readEnv({
        MOCK_UPLOAD_PROVIDER: "false",
      }),
    (error) =>
      error instanceof EnvError &&
      error.message.includes("MOCK_UPLOAD_PROVIDER=false requires MINIO_ENDPOINT.") &&
      error.message.includes("MOCK_UPLOAD_PROVIDER=false requires MINIO_ACCESS_KEY.") &&
      error.message.includes("MOCK_UPLOAD_PROVIDER=false requires MINIO_SECRET_KEY.") &&
      error.message.includes("MOCK_UPLOAD_PROVIDER=false requires MINIO_BUCKET."),
  );
});

test("accepts production config when mock providers are disabled", () => {
  const env = readEnv({
    APP_ENV: "production",
    APP_URL: "https://neo.example",
    DATABASE_URL: "postgresql://neo:secret@postgres.example:5432/neo",
    MOCK_WHATSAPP_PROVIDER: "false",
    MOCK_PAYMENT_PROVIDER: "false",
    MOCK_LOGISTICS_PROVIDER: "false",
    LOGISTICS_PROVIDER: "manual",
    MOCK_AI_PROVIDER: "false",
    MOCK_IDENTITY_PROVIDER: "false",
    MOCK_UPLOAD_PROVIDER: "false",
    AUTH_SESSION_SECRET: "production-session-fixture-secret",
    META_APP_SECRET: "meta-app-secret",
    META_WHATSAPP_ACCESS_TOKEN: "meta-token",
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: "business-account",
    META_WHATSAPP_PHONE_NUMBER_ID: "phone-number",
    META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify-token",
    META_WHATSAPP_ADDRESS_FLOW_ID: "address-flow",
    META_WHATSAPP_PAYMENT_FLOW_ID: "payment-flow",
    META_WHATSAPP_VERIFICATION_FLOW_ID: "identity-flow",
    DOJAH_APP_ID: "dojah-app",
    DOJAH_PRIVATE_KEY: "dojah-private-key",
    PAYSTACK_SECRET_KEY: "sk_test_live-provider",
    OPENAI_API_KEY: "openai-live-provider",
    MINIO_ENDPOINT: "https://minio.example",
    MINIO_ACCESS_KEY: "minio-access",
    MINIO_SECRET_KEY: "minio-secret",
    MINIO_BUCKET: "neo-private-uploads",
    PROVIDER_CERTIFICATION_ENVIRONMENT: "production-lagos-1",
    META_CREDENTIAL_VERSION: "meta-2026-07-a",
    PAYMENT_CREDENTIAL_VERSION: "paystack-2026-07-a",
    UPLOAD_CREDENTIAL_VERSION: "minio-2026-07-a",
    IDENTITY_CREDENTIAL_VERSION: "dojah-2026-07-a",
  });

  assert.equal(env.APP_URL, "https://neo.example");
  assert.equal(isFullyMocked(env), false);
});

test("accepts a fail-closed disabled NIN provider without Dojah credentials or a seller verification Flow", () => {
  const source = productionEnv();
  source.NIN_PROVIDER = "disabled";
  delete source.DOJAH_APP_ID;
  delete source.DOJAH_PRIVATE_KEY;
  delete source.IDENTITY_CREDENTIAL_VERSION;
  delete source.META_WHATSAPP_VERIFICATION_FLOW_ID;

  const env = readEnv(source);

  assert.equal(env.NIN_PROVIDER, "disabled");
  assert.equal(env.META_WHATSAPP_VERIFICATION_FLOW_ID, undefined);
});

test("rejects a seller verification Flow while the NIN provider is disabled", () => {
  assert.throws(
    () => readEnv({ ...productionEnv(), NIN_PROVIDER: "disabled" }),
    (error) => error instanceof EnvError && error.message.includes("NIN_PROVIDER=disabled cannot expose META_WHATSAPP_VERIFICATION_FLOW_ID"),
  );
});

test("requires non-secret certification scope and credential rotation labels in production", () => {
  const source = productionEnv();
  delete source.PROVIDER_CERTIFICATION_ENVIRONMENT;
  delete source.PAYMENT_CREDENTIAL_VERSION;
  assert.throws(
    () => readEnv(source),
    (error) => error instanceof EnvError
      && error.message.includes("PROVIDER_CERTIFICATION_ENVIRONMENT is required")
      && error.message.includes("PAYMENT_CREDENTIAL_VERSION is required"),
  );
  assert.throws(
    () => readEnv({ ...productionEnv(), META_CREDENTIAL_VERSION: "bad secret value" }),
    (error) => error instanceof EnvError && error.message.includes("META_CREDENTIAL_VERSION must be a non-secret version label"),
  );
  assert.throws(
    () => readEnv({ ...productionEnv(), PAYMENT_CREDENTIAL_VERSION: "sk_live_not-a-version" }),
    (error) => error instanceof EnvError && error.message.includes("PAYMENT_CREDENTIAL_VERSION must be a non-secret version label"),
  );
});

test("requires local server secrets before live integration tests run", () => {
  assert.throws(
    () => readEnv({ RUN_LIVE_INTEGRATION_TESTS: "true" }),
    (error) =>
      error instanceof EnvError &&
      error.message.includes("RUN_LIVE_INTEGRATION_TESTS=true requires META_WHATSAPP_ACCESS_TOKEN.") &&
      error.message.includes("RUN_LIVE_INTEGRATION_TESTS=true requires OPENAI_API_KEY."),
  );
});

test("accepts live integration test opt-in when required local secrets exist", () => {
  const env = readEnv({
    RUN_LIVE_INTEGRATION_TESTS: "true",
    META_APP_SECRET: "meta-app-secret",
    META_WHATSAPP_ACCESS_TOKEN: "meta-token",
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: "business-account",
    META_WHATSAPP_PHONE_NUMBER_ID: "phone-number",
    META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify-token",
    DOJAH_APP_ID: "dojah-app",
    DOJAH_PRIVATE_KEY: "dojah-private-key",
    OPENAI_API_KEY: "openai-key",
  });

  assert.equal(env.RUN_LIVE_INTEGRATION_TESTS, true);
});

function productionEnv(): Record<string, string> {
  return {
    APP_ENV: "production",
    APP_URL: "https://neo.example",
    DATABASE_URL: "postgresql://neo:secret@postgres.example:5432/neo",
    MOCK_WHATSAPP_PROVIDER: "false",
    MOCK_PAYMENT_PROVIDER: "false",
    MOCK_LOGISTICS_PROVIDER: "false",
    LOGISTICS_PROVIDER: "manual",
    MOCK_AI_PROVIDER: "false",
    MOCK_IDENTITY_PROVIDER: "false",
    MOCK_UPLOAD_PROVIDER: "false",
    AUTH_SESSION_SECRET: "production-session-fixture-secret",
    META_APP_SECRET: "meta-app-secret",
    META_WHATSAPP_ACCESS_TOKEN: "meta-token",
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: "business-account",
    META_WHATSAPP_PHONE_NUMBER_ID: "phone-number",
    META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify-token",
    META_WHATSAPP_ADDRESS_FLOW_ID: "address-flow",
    META_WHATSAPP_PAYMENT_FLOW_ID: "payment-flow",
    META_WHATSAPP_VERIFICATION_FLOW_ID: "identity-flow",
    DOJAH_APP_ID: "dojah-app",
    DOJAH_PRIVATE_KEY: "dojah-private-key",
    PAYSTACK_SECRET_KEY: "sk_test_live-provider",
    OPENAI_API_KEY: "openai-live-provider",
    MINIO_ENDPOINT: "https://minio.example",
    MINIO_ACCESS_KEY: "minio-access",
    MINIO_SECRET_KEY: "minio-secret",
    MINIO_BUCKET: "neo-private-uploads",
    PROVIDER_CERTIFICATION_ENVIRONMENT: "production-lagos-1",
    META_CREDENTIAL_VERSION: "meta-2026-07-a",
    PAYMENT_CREDENTIAL_VERSION: "paystack-2026-07-a",
    UPLOAD_CREDENTIAL_VERSION: "minio-2026-07-a",
    IDENTITY_CREDENTIAL_VERSION: "dojah-2026-07-a",
  };
}

test("NEO_WHATSAPP_PHONE_NUMBER is optional and must be an international number when set", () => {
  assert.equal(readEnv({}).NEO_WHATSAPP_PHONE_NUMBER, undefined);
  assert.equal(readEnv({ NEO_WHATSAPP_PHONE_NUMBER: "+234 800 000 0000" }).NEO_WHATSAPP_PHONE_NUMBER, "+234 800 000 0000");
  assert.throws(
    () => readEnv({ NEO_WHATSAPP_PHONE_NUMBER: "call us" }),
    (error) => error instanceof EnvError && error.message.includes("NEO_WHATSAPP_PHONE_NUMBER must be an international phone number"),
  );
});
