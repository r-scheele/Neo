import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { checkDeliveryRecords, checkStagingConfig, smokeStaging } from "../scripts/staging-readiness";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { readEnv, type RuntimeEnv } from "../src/shared/env";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";

import { configuredStagingWhatsAppRoute } from "../src/shared/whatsapp-routing";
import { certifyPropertyRoute } from "./property-certification-fixture";
import { loadProviderPricing } from "../src/shared/costs/pricing-import";

const good = {
  APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: "true",
  META_WHATSAPP_PHONE_NUMBER_ID: "20002", PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "90009",
  MOCK_WHATSAPP_PROVIDER: "false", CLOSED_BETA_REAL_MONEY_ENABLED: "false", PAYOUT_TRANSFERS_ENABLED: "false",
  PAYMENT_REFUNDS_ENABLED: "false", LOGISTICS_PROVIDER: "manual", PAYSTACK_SECRET_KEY: "sk_test_secretvalue", HOMES_ENABLED: "true",
  CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
  STAGING_SAVED_REQUESTS_ENABLED: "true", STAGING_PERSONAL_ITEMS_ENABLED: "true",
  PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348000000010",
};
const failed = (source: Record<string, string>) =>
  checkStagingConfig(source, () => []).filter((check) => !check.ok).map((check) => check.id);

test("a safe staging configuration passes every check", () => assert.deepEqual(failed(good), []));

test("each unsafe setting is named, without printing any value", () => {
  assert.deepEqual(failed({ ...good, APP_ENV: "production" }), ["app-env"]);
  for (const STAGING_OPEN_ACCESS_ENABLED of ["", "false"]) {
    assert.deepEqual(failed({ ...good, STAGING_OPEN_ACCESS_ENABLED }), ["open-access"]);
  }
  // The sender stays isolated: a staging number must be named and must not be a production one.
  for (const change of [{ META_WHATSAPP_PHONE_NUMBER_ID: "" }, { PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "" },
    { PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "90009, 20002" }]) {
    assert.deepEqual(failed({ ...good, ...change }), ["sender-isolation"]);
  }
  assert.deepEqual(failed({ ...good, MOCK_WHATSAPP_PROVIDER: "true" }), ["real-transport"]);
  assert.deepEqual(failed({ ...good, PAYSTACK_SECRET_KEY: "sk_live_secretvalue" }), ["sandbox-money"]);
  for (const name of ["CLOSED_BETA_REAL_MONEY_ENABLED", "PAYOUT_TRANSFERS_ENABLED", "PAYMENT_REFUNDS_ENABLED"]) {
    assert.deepEqual(failed({ ...good, [name]: "true" }), ["sandbox-money"]);
  }
  assert.deepEqual(failed({ ...good, LOGISTICS_PROVIDER: "sendbox" }), ["sandbox-delivery"]);
  assert.deepEqual(failed({ ...good, HOMES_ENABLED: "false" }), ["homes"]);
  const report = JSON.stringify(checkStagingConfig({ ...good, PAYSTACK_SECRET_KEY: "sk_live_secretvalue" }, () => []));
  assert.doesNotMatch(report, /secretvalue|20002|90009/);
});

test("every spelling the application reads as true is treated as true", () => {
  for (const value of ["1", "yes", " TRUE "]) {
    assert.deepEqual(failed({ ...good, STAGING_OPEN_ACCESS_ENABLED: value.trim() }), []);
    assert.deepEqual(failed({ ...good, PAYOUT_TRANSFERS_ENABLED: value.trim() }), ["sandbox-money"]);
  }
});

test("the legacy retention paths stay off, alone or together", () => {
  const enabled: Record<string, string>[] = [{ RETENTION_ALERTS_ENABLED: "true" }, { RETENTION_SAVED_INTENTS_ENABLED: "1" },
    { RETENTION_ALERTS_ENABLED: "true", RETENTION_SAVED_INTENTS_ENABLED: "true" }];
  for (const flags of enabled) {
    assert.deepEqual(failed({ ...good, ...flags }), ["legacy-retention"]);
  }
  assert.deepEqual(failed({ ...good, RETENTION_ALERTS_ENABLED: "false", RETENTION_SAVED_INTENTS_ENABLED: "false" }), []);
});

test("the application's own environment validation is reported", () => {
  const checks = checkStagingConfig(good, () => ["DATABASE_URL is required."]);
  assert.deepEqual(checks.filter((check) => !check.ok).map((check) => [check.id, check.detail]),
    [["env-valid", "DATABASE_URL is required."]]);
});

type Route = [number, unknown, string?];
async function fixture(t: test.TestContext, routes: Record<string, Route>, fallback: Route = [404, "Not found"]) {
  const methods: string[] = [];
  const server = createServer((request, response) => {
    methods.push(request.method!);
    const [status, body, type] = routes[request.url!] ?? fallback;
    response.writeHead(status, { "content-type": type ?? (typeof body === "string" ? "text/plain" : "application/json") })
      .end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, methods };
}
const health = { ok: true, appEnv: "staging", mockProvidersEnabled: false, whatsappMocked: false, applicationRelease: "neo-app@0.1.0-abc",
  publicTesting: { commerce: false, homes: false, stagingOpenAccess: true } };
const html = (body: string): Route => [200, body, "text/html; charset=utf-8"];
const sell = html('<h1>Sign in to sell</h1><form class="checkout-form" method="post" action="/sell/start"><input name="phoneNumber"></form>');
const interest = html('<h1>Sign in to connect</h1><form method="post" action="/interest"><input name="state"><input name="phone"></form>');
const wired: Record<string, Route> = { "/health": [200, health], "/ready": [200, { ok: true }], "/sell": sell, "/interest": interest };
const failing = async (t: test.TestContext, routes: Record<string, Route>, fallback?: Route) =>
  (await smokeStaging((await fixture(t, routes, fallback)).base)).filter((check) => !check.ok).map((check) => check.id);
const pages = ["sell-page", "interest-page"];

test("the smoke test only reads, and passes a wired staging server", async (t) => {
  const { base, methods } = await fixture(t, wired);
  const checks = await smokeStaging(base);
  assert.deepEqual(checks.filter((check) => !check.ok), []);
  assert.ok(methods.length >= 4 && methods.every((method) => method === "GET"));
});

test("both profiles reject simulated or unreported WhatsApp even if other providers are live", async t => {
  for (const whatsappMocked of [true, undefined]) {
    const { base } = await fixture(t, { ...wired, "/health": [200, { ...health, whatsappMocked }] });
    for (const options of [{}, { profile: "reminder" as const }]) {
      const checks = await smokeStaging(base, undefined, options);
      assert.deepEqual(checks.filter(check => !check.ok).map(check => check.id), ["health"]);
    }
  }
});

test("missing customer pages and a wrong environment fail", async (t) => {
  assert.deepEqual(await failing(t, { "/health": [200, { ...health, appEnv: "production" }], "/ready": [503, ""] }),
    ["health", "ready", ...pages]);
});

test("a 200 catch-all, the wrong page or a redirect is not a customer page", async (t) => {
  const running: Route = [200, "Neo is running. Check /health or /stores/{store-slug}.\n"];
  assert.deepEqual(await failing(t, { "/health": [200, health] }, running), ["ready", ...pages]);
  assert.deepEqual(await failing(t, { ...wired, "/sell": interest, "/interest": sell }), pages);
  const home = html("<h1>Welcome to Neo</h1>");
  assert.deepEqual(await failing(t, { ...wired, "/sell": home, "/interest": home }), pages);
  assert.deepEqual(await failing(t, { ...wired, "/sell": [302, ""], "/interest": [303, ""] }), pages);
  assert.deepEqual(await failing(t, { ...wired, "/sell": [200, sell[1], "text/plain"] }), ["sell-page"]);
  assert.deepEqual(await failing(t, { ...wired, "/ready": [200, { ok: false }] }), ["ready"]);
});

test("the server must report staging open to everyone", async (t) => {
  for (const publicTesting of [{ stagingOpenAccess: false }, { commerce: true, homes: true }, {}, undefined]) {
    assert.deepEqual(await failing(t, { ...wired, "/health": [200, { ...health, publicTesting }] }), ["public-access"]);
  }
  // The product beta flags may be on or off: staging open access is what admits everyone.
  assert.deepEqual(await failing(t, { ...wired, "/health": [200, { ...health,
    publicTesting: { commerce: true, homes: true, stagingOpenAccess: true } }] }), []);
});

test("readiness must be a 200 JSON answer that says ok", async (t) => {
  for (const ready of [[503, { ok: true }], [200, {}], [200, { ok: "true" }], [200, "ok"],
    [200, JSON.stringify({ ok: true }), "text/html"]] as Route[]) {
    assert.deepEqual(await failing(t, { ...wired, "/ready": ready }), ["ready"]);
  }
});

// The page markers must match what the application really renders, and what it answers when the pages are not composed.
test("the real application passes the page checks only when the pages are composed", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const env: RuntimeEnv = {
    APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", PROCESS_ROLE: "web", RUN_LIVE_INTEGRATION_TESTS: false,
    MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true,
    MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, AUTH_SESSION_SECRET: "staging-readiness-test",
  };
  const site = {
    routes: [{ routeId: "shop", tenantId: "neo", domain: "commerce", channel: "whatsapp", environment: "test", enabled: true } as ChannelRoute],
    delivery: { deliver: async () => {} },
  };
  const passed = async (pages: object) => {
    const server = createAppServer({ db, env, ...pages });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const checks = await smokeStaging(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      return checks.filter((check) => check.ok).map((check) => check.id);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  };
  assert.deepEqual(await passed({}), ["ready"]);
  assert.deepEqual(await passed({ ownerSession: site, itemInterest: { ...site, mock: { verify: async () => false } } }),
    ["ready", "sell-page", "interest-page"]);
});

test("a remote host must be HTTPS and named on purpose", async () => {
  await assert.rejects(smokeStaging("http://staging-app.example.test"), /HTTPS/);
  await assert.rejects(smokeStaging("https://staging-app.example.test"), /--allow-host/);
});

const reminder = { ...good, STAGING_REMINDER_SENDS: "1:+2348000000001", NEO_WHATSAPP_ACCOUNT_TIMEZONE: "Africa/Lagos", HOMES_ENABLED: "false",
  NEO_TASK_WAKE_PRODUCTION_ENABLED: "true", PROCESS_ROLE: "all", STAGING_PRIVATE_TURNS_ENABLED: "true" };
const reminderFailed = (source: Record<string, string>) =>
  checkStagingConfig(source, () => [], "reminder").filter((check) => !check.ok).map((check) => check.id);

test("the reminder profile needs a sweeping worker, no tester list and not Homes", () => {
  assert.deepEqual(reminderFailed(reminder), []);
  for (const COMMERCE_WHATSAPP_ENABLED of ["false", "0", " NO "]) {
    assert.deepEqual(reminderFailed({ ...reminder, COMMERCE_WHATSAPP_ENABLED }), ["commerce-whatsapp"]);
  }
  assert.deepEqual(reminderFailed({ ...reminder, NEO_TASK_WAKE_PRODUCTION_ENABLED: "false" }), ["task-wakes"]);
  assert.deepEqual(reminderFailed({ ...reminder, NEO_TASK_WAKE_PRODUCTION_ENABLED: "" }), ["task-wakes"]);
  assert.deepEqual(reminderFailed({ ...reminder, PROCESS_ROLE: " web " }), ["worker-role"]);
  assert.deepEqual(reminderFailed({ ...reminder, NEO_NOTIFICATION_DISPATCH_ENABLED: "true" }), ["dispatch-flag"]);
  assert.deepEqual(reminderFailed({ ...reminder, STAGING_OPEN_ACCESS_ENABLED: "false" }), ["open-access"]);
});

test("the reminder profile reads only health and readiness", async (t) => {
  const { base, methods } = await fixture(t, { "/health": [200, health], "/ready": [200, { ok: true }] });
  const checks = await smokeStaging(base, undefined, { profile: "reminder" });
  assert.deepEqual(checks.map((check) => [check.id, check.ok]), [["health", true], ["public-access", true], ["ready", true]]);
  assert.equal(methods.length, 2);
});

test("the running release must end with the expected commit", async (t) => {
  const commit = "db019efbc380ee03217de7956874e933d626126c";
  const run = async (applicationRelease: string, expectCommit: string) => {
    const { base } = await fixture(t, { ...wired, "/health": [200, { ...health, applicationRelease }] });
    return (await smokeStaging(base, undefined, { expectCommit })).find((check) => check.id === "release")?.ok;
  };
  assert.equal(await run(`neo-app@0.1.0-${commit}`, commit), true);
  assert.equal(await run("neo-app@0.1.0-ff9ff917bc67752a4670ade728bf07dfa32ea159", commit), false);
  assert.equal(await run("unversioned", commit), false);
  await assert.rejects(run(`neo-app@0.1.0-${commit}`, "db019"), /full commit/);
});

test("the reminder profile needs the private conversation switch", () => {
  for (const value of ["", "false"]) {
    assert.deepEqual(reminderFailed({ ...reminder, STAGING_PRIVATE_TURNS_ENABLED: value }), ["private-turns"]);
  }
});

test("the worker role is read as the application reads it, including its default", () => {
  for (const PROCESS_ROLE of ["", " ", "all", "Worker"]) assert.deepEqual(reminderFailed({ ...reminder, PROCESS_ROLE }), []);
  for (const PROCESS_ROLE of ["web", "WEB", "workers", "none"]) {
    assert.deepEqual(reminderFailed({ ...reminder, PROCESS_ROLE }), ["worker-role"]);
  }
});

test("the journey needs private saves, item pages and a public WhatsApp number", () => {
  for (const [name, check] of [["STAGING_SAVED_REQUESTS_ENABLED", "saved-requests"],
    ["STAGING_PERSONAL_ITEMS_ENABLED", "personal-items"],
    ["PUBLIC_WHATSAPP_PHONE_NUMBER", "public-number"]] as const) {
    const { [name]: _, ...absent } = good;
    assert.deepEqual(failed(absent), [check]);
    assert.deepEqual(failed({ ...good, [name]: "" }), [check]);
  }
  for (const PUBLIC_WHATSAPP_PHONE_NUMBER of ["2348000000010", "+01234567890", "not-a-number"]) {
    assert.deepEqual(failed({ ...good, PUBLIC_WHATSAPP_PHONE_NUMBER }), ["public-number"]);
  }
});

test("public replies need the outbox and do not require checkout writes", () => {
  const checkoutOff = { CLOSED_BETA_PROVIDER_WRITES_ENABLED: "false", AUTOMATED_COMMERCE_WRITES_ENABLED: "false" };
  assert.deepEqual(failed({ ...good, ...checkoutOff }), []);
  assert.deepEqual(reminderFailed({ ...reminder, ...checkoutOff }), []);
  assert.deepEqual(failed({ ...good, WHATSAPP_DELIVERY_MODE: "direct" }), ["reply-outbox"]);
  assert.deepEqual(reminderFailed({ ...reminder, WHATSAPP_DELIVERY_MODE: "direct" }), ["reply-outbox"]);
});

test("reminder readiness requires one named number and the billing time zone", () => {
  for (const value of ["", "1:*", "2:+2348000000001", "1:+2348000000001,+2348000000002"]) {
    assert.deepEqual(reminderFailed({ ...reminder, STAGING_REMINDER_SENDS: value }), ["reminder-recipient"]);
  }
  assert.deepEqual(reminderFailed({ ...reminder, NEO_WHATSAPP_ACCOUNT_TIMEZONE: "" }), ["account-timezone"]);
});

test("the CLI rejects missing or blank values before contacting the server", async (t) => {
  const { base, methods } = await fixture(t, wired);
  for (const args of [["--expect-commit"], ["--env-file", ""], ["--env-file=  "], ["--allow-host="], ["--base-url="]]) {
    await assert.rejects(promisify(execFile)(process.execPath, ["--import", "tsx", "--",
      new URL("../scripts/staging-readiness.ts", import.meta.url).pathname,
      "--profile", "reminder", "--base-url", base, ...args]), { code: 2 });
  }
  assert.deepEqual(methods, []);
});

test("health details never echo a server-supplied release label", async (t) => {
  const { base } = await fixture(t, { ...wired, "/health": [200, { ...health, applicationRelease: "private-label" }] });
  assert.doesNotMatch(JSON.stringify(await smokeStaging(base)), /private-label/);
});

const mapping = { routeId: "commerce-primary", tenantId: "neo", homesTenantId: "neo-homes", catalogue: "local",
  accountId: "40001", addressId: "30001" };
const evidence = { routeId: "commerce-primary", accountId: "40001", phoneNumberId: "30001", homesTenantId: "neo-homes",
  verifiedAt: "2026-08-03T00:00:00Z", expiresAt: "2026-08-09T00:00:00Z" };
const zeroRate = { provider: "Meta", product: "WhatsApp Business Platform", model: "",
  operation: "service message (delivered, non-template inside open customer-service window)", market: "NG",
  billingCategory: "messaging", unit: "delivered message", currency: "NGN", unitPrice: "0", tiers: [], freeAllowance: null,
  effectiveFrom: "2026-08-01", effectiveTo: null, sourceUrl: "https://example.com/rate", verifiedOn: "2026-08-01",
  confidence: "verified" as const };
const stagingSource = {
  ...Object.fromEntries(["PAYMENT", "LOGISTICS", "AI", "IDENTITY", "NIN", "UPLOAD"].map(name => [`MOCK_${name}_PROVIDER`, "true"])),
  APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: "true", STAGING_SAVED_REQUESTS_ENABLED: "true",
  STAGING_PRIVATE_TURNS_ENABLED: "true", APP_URL: "https://stage.example.test",
  DATABASE_URL: "postgresql://localhost:5549/staging_fixture", AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing",
  PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test", PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test",
  PRODUCTION_FORBIDDEN_HOSTS: "production.example.test", PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures",
  PRODUCTION_FORBIDDEN_WABA_IDS: "10001", PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001", STAGING_ALLOWED_RECIPIENT_PHONES: "",
  CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true", AUTOMATED_COMMERCE_WRITES_ENABLED: "true",
  PAYSTACK_SECRET_KEY: "sk_test_synthetic_fixture", CLOSED_BETA_PHONE_NUMBERS: "", MOCK_WHATSAPP_PROVIDER: "false",
  META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic-verify-token", META_CREDENTIAL_VERSION: "meta-staging-fixture",
  META_WHATSAPP_ACCESS_TOKEN: "synthetic-access-token", META_WHATSAPP_PHONE_NUMBER_ID: "30001",
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "40001",
};

const rental = { ...stagingSource, META_APP_SECRET: "synthetic-app-secret", STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify(mapping),
  STAGING_PROPERTY_ALERT_ZERO_CHARGE: JSON.stringify(evidence) };

test("rental alerts require their own evidence and worker but no reminder wake", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T09:50:00Z") });
  const failures = (changes: Record<string, string>) =>
    checkStagingConfig({ ...rental, ...changes }, undefined, "rental").filter(c => !c.ok).map(c => c.id);
  assert.deepEqual(failures({}), []);
  for (const COMMERCE_WHATSAPP_ENABLED of ["false", "0", " NO "]) {
    assert.deepEqual(failures({ COMMERCE_WHATSAPP_ENABLED }), ["commerce-whatsapp"]);
  }
  assert.deepEqual(failures({ PROCESS_ROLE: "web" }), ["worker-role"]);
  assert.deepEqual(failures({ STAGING_PROPERTY_ALERT_ZERO_CHARGE: "" }), ["rental-charge"]);
  assert.deepEqual(failures({ STAGING_PRIVATE_HOMES_ROUTE: "", STAGING_PROPERTY_ALERT_ZERO_CHARGE: "" }), ["rental-route", "rental-charge"]);
  assert.ok(failures({ STAGING_PROPERTY_ALERT_ZERO_CHARGE: JSON.stringify({ ...evidence, accountId: "wrong" }) }).includes("rental-charge"));
  t.mock.timers.tick(7 * 86400000);
  assert.deepEqual(failures({}), ["rental-charge"]);
});

test("delivery diagnostics distinguish missing rates, paid rates and exact route certification", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const env = readEnv(rental);
  const at = "2026-08-03T09:50:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  const failures = async (profile: "reminder" | "rental", settings = env) => {
    const checks = await checkDeliveryRecords(db, settings, profile);
    assert.doesNotMatch(JSON.stringify(checks), /synthetic|40001|30001|stage.example/);
    return checks.filter(c => !c.ok).map(c => c.id);
  };
  assert.deepEqual(await failures("rental"), ["rental-certification", "rental-cost"]);
  await certifyPropertyRoute(db, env, configuredStagingWhatsAppRoute(env), "meta", at);
  assert.deepEqual(await failures("reminder"), ["reminder-cost"]);
  await loadProviderPricing(db, [zeroRate]);
  assert.deepEqual(await failures("rental"), []);
  assert.deepEqual(await failures("reminder"), ["reminder-cost"], "no exchange rate yet");
  await db.execute(`INSERT INTO neo_cost_fx_rates (id,currency,effective_on,ngn_minor_per_minor,source_url,verified_on,confidence)
    VALUES ('fx','USD','2026-08-01','1500','https://example.com/fx','2026-08-01','verified')`);
  assert.deepEqual(await failures("reminder"), []);
  assert.deepEqual(await failures("rental", { ...env, META_CREDENTIAL_VERSION: "rotated" }), ["rental-certification"]);
  await loadProviderPricing(db, [{ ...zeroRate, unitPrice: "1", effectiveFrom: "2026-08-04", verifiedOn: "2026-08-04" }]);
  t.mock.timers.tick(86400000);
  assert.deepEqual(await failures("rental"), ["rental-cost"]);
  assert.deepEqual(await failures("reminder"), [], "a small price is allowed for the one reminder");
  await db.execute(`INSERT INTO audit_logs (id, actor_type, actor_id, action, entity_type, entity_id, created_at)
    VALUES ('used', 'system', 'neo-notifications', 'notification.reminder_reserved', 'neo_notification_attempt', 'a', $1)`, [at]);
  assert.deepEqual(await failures("reminder"), ["reminder-attempt"]);
});
