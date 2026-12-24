import assert from "node:assert/strict";
import { after, before, test } from "node:test";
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
