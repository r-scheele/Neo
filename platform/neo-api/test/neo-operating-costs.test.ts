import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { adjustCost, recordCost, type CostInput } from "../src/shared/costs/events";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { findCostFx, findCostRate, priceCostQuantity } from "../src/shared/costs/pricing";

const db = openTestDatabase();
before(() => runMigrations(db));
after(() => db.close());

const date = new Date("2026-10-01T02:03:00Z");
const next = new Date("2026-11-01T00:00:00Z");
const key = { provider: "fixture", product: "model", model: "fixture-model", operation: "plan",
  market: "global", category: "cached_input", unit: "token" };

async function addRate(id: string, overrides: Partial<typeof key> = {}, effective = date, opts: {
  tiers?: { from: string; minorPerUnit: string }[]; free?: string; currency?: string; expires?: Date;
} = {}) {
  const rate = { ...key, ...overrides };
  await db.execute(`INSERT INTO neo_cost_rates (id, provider, product, model, operation, market, category, unit, currency,
    effective_at, expires_at, tiers, monthly_free_units, source_url, verified_on, confidence)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,'https://pricing.example.test/rates',$10::timestamptz::date,'verified')`,
  [id, rate.provider, rate.product, rate.model, rate.operation, rate.market, rate.category, rate.unit,
    opts.currency ?? "USD", effective.toISOString(), opts.expires?.toISOString() ?? null,
    JSON.stringify(opts.tiers ?? [{ from: "0", minorPerUnit: "0.000001" }]), opts.free ?? "0"]);
}

test("pricing versions preserve past rates and use exact marginal tiers and dated FX", async () => {
  await addRate("cached-v1", {}, date, { free: "10",
    tiers: [{ from: "0", minorPerUnit: "0.000001" }, { from: "100", minorPerUnit: "0.0000005" }] });
  await addRate("cached-v2", {}, next, { expires: new Date("2026-12-01T00:00:00Z") });
  await db.execute(`INSERT INTO neo_cost_fx_rates (id,currency,effective_on,ngn_minor_per_minor,source_url,verified_on,confidence)
    VALUES ('usd-oct','USD','2026-10-01',1531.22,'https://fx.example.test','2026-10-01','verified')`);
  const historical = await findCostRate(db, key, new Date("2026-10-31T23:00:00Z"));
  assert.equal(historical?.id, "cached-v1");
  assert.deepEqual(await priceCostQuantity(db, historical!, "125"), {
    amount: "0.000107500000000000", free: "10.000000000000000000",
  });
  assert.equal((await findCostRate(db, key, next))?.id, "cached-v2");
  assert.equal(await findCostRate(db, key, new Date("2026-12-01T00:00:00Z")), undefined);
  assert.equal(await findCostRate(db, { ...key, category: "unpriced" }, date), undefined);
  assert.equal((await findCostFx(db, "USD", date))?.ngn_minor_per_minor, "1531.220000000000000000");
  assert.equal(await findCostFx(db, "USD", new Date("2026-09-30T23:59:59Z")), undefined);
  await assert.rejects(db.execute("UPDATE neo_cost_rates SET markup_bps=1 WHERE id='cached-v1'"), { code: "23514" });
  await assert.rejects(db.execute("DELETE FROM neo_cost_fx_rates WHERE id='usd-oct'"), { code: "23514" });
  await assert.rejects(addRate("bad-tier", { category: "bad" }, date, { tiers: [{ from: "1", minorPerUnit: "0" }] }), { code: "23514" });
});

test("incurred attempts and receipts deduplicate, corrections restate, and participant erasure removes identifiable evidence", async () => {
  const customer = await createUser(db, { phoneNumber: "+2348030517001", name: "Cost fixture", roles: ["merchant_owner"] });
  const input: CostInput = { ...key, environment: "test", sourceOperationId: "op", attemptId: "one", participantId: customer.id,
    capability: "planner", occurredAt: date, quantity: "2", outcome: "failure", evidence: "actual", volumeAccount: "model-account",
    receiptRef: "fixture-receipt" };
  const first = await recordCost(db, input);
  assert.equal(first.amount_minor, "0.000000000000000000");
  const duplicate = await recordCost(db, { ...input, quantity: "5" });
  assert.deepEqual(duplicate, first);
  assert.deepEqual(await recordCost(db, { ...input, attemptId: "duplicate-receipt" }), first);
  const retry = await recordCost(db, { ...input, provider: "second-fixture", attemptId: "two", retry: true,
    receiptRef: undefined, observed: { amountMinor: "0.00012", currency: "USD" } });
  assert.equal(retry.ngn_minor, "0.183746400000000000");
  const noCost = await recordCost(db, { ...input, attemptId: "three", receiptRef: undefined, evidence: "non_billable" });
  assert.equal(noCost.ngn_minor, "0.000000000000000000");
  const missing = await recordCost(db, { ...input, attemptId: "four", category: "unknown-rate", receiptRef: undefined });
  assert.equal(missing.state, "missing");
  assert.equal(missing.amount_minor, null);
  const correction = { ...input, eventId: retry.id, reconciliationRef: "invoice-row-1", amountMinor: "0.00013", currency: "USD" };
  const adjusted = await adjustCost(db, correction);
  assert.equal(adjusted.ngn_minor, "0.199058600000000000");
  assert.equal((await adjustCost(db, correction)).id, adjusted.id);
  assert.deepEqual(await db.queryOne("SELECT count(*)::int AS count,sum(ngn_minor) AS total FROM neo_current_cost_events WHERE participant_id=$1", [customer.id]),
    { count: 4, total: "0.199058600000000000" });
  await assert.rejects(db.execute("DELETE FROM neo_cost_events WHERE id=$1", [first.id]), { code: "23514" });
  await db.execute("UPDATE users SET identity_state='erased' WHERE id=$1", [customer.id]);
  assert.equal(await db.queryOne("SELECT 1 FROM neo_cost_events WHERE participant_id=$1", [customer.id]), undefined);
  await assert.rejects(recordCost(db, input), /Invalid cost participant/);
});
