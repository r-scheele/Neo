import assert from "node:assert/strict";
import test from "node:test";
import prices from "../../../docs/neo-core/0517-provider-pricing.json" with { type: "json" };
import { importPricing, stagingDatabase } from "../scripts/import-staging-whatsapp-pricing";
import { openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { findCostFx, findCostRate } from "../src/shared/costs/pricing";
import { databaseTargetSha256 } from "../src/shared/release-qualification";

test("pricing rejects non-staging and redirected targets", () => {
  const source = {
    ...Object.fromEntries(["WHATSAPP", "PAYMENT", "LOGISTICS", "AI", "IDENTITY", "NIN", "UPLOAD"].map(k => [`MOCK_${k}_PROVIDER`, "true"])),
    APP_ENV: "staging", APP_URL: "https://stage.example.test", DATABASE_URL: "postgresql://stage.example.test/neo",
    AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing", PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test",
    PRODUCTION_FORBIDDEN_DB_HOSTS: "prod.example.test", PRODUCTION_FORBIDDEN_HOSTS: "production.example.test",
    PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures", PRODUCTION_FORBIDDEN_WABA_IDS: "10001",
    PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001", STAGING_ALLOWED_RECIPIENT_PHONES: "+2348000000001",
  };
  assert.equal(stagingDatabase(source), source.DATABASE_URL);
  for (const APP_ENV of ["production", "test", "local", undefined]) assert.throws(() => stagingDatabase({ ...source, APP_ENV }));
  for (const DATABASE_URL of ["postgresql://prod.example.test/neo", source.DATABASE_URL + "?host=prod.example.test",
    source.DATABASE_URL + "?options=unsafe"]) assert.throws(() => stagingDatabase({ ...source, DATABASE_URL }));
  assert.throws(() => stagingDatabase({ ...source, NEO_TEST_POSTGRES_SCHEMA: "other" }));
});

test("pricing checks the target and quote and replays without duplicates", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const url = testPostgresDatabaseUrl();
  const target = await databaseTargetSha256(db, url);
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const quote = { currency: "USD", ngnPerUsd: "123.456789", confidence: "verified", effectiveOn: today,
    verifiedOn: today, expiresOn: new Date(+now + 86400000).toISOString().slice(0, 10), sourceUrl: "https://fixture.example.test/fx" };
  const load = (changes = {}) => importPricing(db, url, target, { ...quote, ...changes });
  await assert.rejects(importPricing(db, url, "0".repeat(64), quote), /target mismatch/);
  for (const invalid of [{ currency: "EUR" }, { ngnPerUsd: "0" }, { ngnPerUsd: "1e9" }, { confidence: "estimated" },
    { sourceUrl: "http://example.test" }, { verifiedOn: "2026-02-31" }, { expiresOn: today }]) await assert.rejects(load(invalid));
  const counts = () => db.queryOne(`SELECT (SELECT count(*)::int FROM neo_cost_rates) AS prices,
    (SELECT count(*)::int FROM neo_cost_fx_rates) AS fx, (SELECT count(*)::int FROM neo_notification_templates) AS templates`);
  assert.deepEqual(await counts(), { prices: 0, fx: 0, templates: 0 });
  await load();
  await load();
  await assert.rejects(load({ ngnPerUsd: "456" }), /Conflicting/);
  const expected = prices.filter(p => p.provider === "Meta" && p.product === "WhatsApp Business Platform");
  assert.deepEqual(await counts(), { prices: expected.length, fx: 1, templates: 0 });
  const stored = await db.query("SELECT source_record FROM neo_cost_rates ORDER BY import_sequence");
  assert.deepEqual(stored.map(row => row.source_record), expected);
  const fx = await findCostFx(db, "USD", now);
  assert.equal(fx?.confidence, "verified");
  assert.equal(Number(fx?.ngn_minor_per_minor), Number(quote.ngnPerUsd));
  for (const category of ["service", "marketing"]) {
    const rate = await findCostRate(db, { provider: "meta", product: "whatsapp", operation: "send", market: "NG",
      category, unit: "message" }, new Date(expected[0].verifiedOn));
    assert.equal(rate?.currency, "USD");
    assert.equal(rate?.confidence, "verified");
  }
  await db.execute(`INSERT INTO neo_cost_rates
    (id, provider, product, operation, market, category, unit, currency, effective_at, source_url, verified_on, confidence)
    VALUES ('other','meta','whatsapp','send','NG','service','message','USD',now(),$1,$2,'unverified')`,
  [quote.sourceUrl, today]);
  await assert.rejects(load(), /Existing WhatsApp pricing differs/);
});

test("a conflicting committed USD quote survives while the import rolls back all WhatsApp prices", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const url = testPostgresDatabaseUrl();
  const target = await databaseTargetSha256(db, url);
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const quote = { currency: "USD", ngnPerUsd: "123.456789", confidence: "verified", effectiveOn: today,
    verifiedOn: today, expiresOn: new Date(now + 86400000).toISOString().slice(0, 10), sourceUrl: "https://fixture.example.test/fx" };
  await db.execute(`INSERT INTO neo_cost_fx_rates (id,currency,effective_on,expires_on,ngn_minor_per_minor,source_url,verified_on,confidence)
    VALUES ('fixture','USD',$1,$2,1,$3,$1,'verified')`, [today, quote.expiresOn, quote.sourceUrl]);
  const before = await db.query("SELECT * FROM neo_cost_fx_rates");
  assert.equal(before.length, 1);

  await assert.rejects(importPricing(db, url, target, quote), /Conflicting/);

  assert.deepEqual(await db.query("SELECT * FROM neo_cost_rates"), []);
  assert.deepEqual(await db.query("SELECT * FROM neo_cost_fx_rates"), before);
});
