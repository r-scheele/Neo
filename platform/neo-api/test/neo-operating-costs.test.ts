import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { createUser } from "../src/commerce/commerce";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { allocateCost } from "../src/shared/costs/allocation";
import { reconcileOperatingReservation, releaseOperatingReservation, reserveOperatingCost, resolveMeteringGap, settleOperatingCost } from "../src/shared/costs/budgets";
import { readOperatingCostReport } from "../src/shared/costs/reports";
import { observeOperatingCost, recordModelCost, recordWhatsAppCost } from "../src/shared/costs/metering";
import { adjustCost, recordCost, repriceCost, type CostInput } from "../src/shared/costs/events";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { findCostFx, findCostRate, priceCostQuantity } from "../src/shared/costs/pricing";
import { loadProviderPricing } from "../src/shared/costs/pricing-import";

const schema = `neo_test_0517_${crypto.randomUUID().replaceAll("-", "")}`;
const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
let peer: ReturnType<typeof openDatabase>;
before(async () => {
  await runMigrations(db);
  peer = openDatabase(testPostgresDatabaseUrl(), { schema });
});
after(async () => { await peer?.close(); await db.close(); });

const date = new Date("2026-10-01T02:03:00Z");
const next = new Date("2026-11-01T00:00:00Z");
const key = { provider: "fixture", product: "model", model: "fixture-model", operation: "plan",
  market: "global", category: "cached_input", unit: "token" };

async function addRate(id: string, overrides: Partial<typeof key> = {}, effective = date, opts: {
  tiers?: { from: string; minorPerUnit: string }[]; free?: string; currency?: string; expires?: Date; volumeGroup?: string;
} = {}) {
  const rate = { ...key, ...overrides };
  await db.execute(`INSERT INTO neo_cost_rates (id, provider, product, model, operation, market, category, unit, currency,
    effective_at, expires_at, tiers, monthly_free_units, source_url, verified_on, confidence, volume_group)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,'https://pricing.example.test/rates',$10::timestamptz::date,'verified',$14)`,
  [id, rate.provider, rate.product, rate.model, rate.operation, rate.market, rate.category, rate.unit,
    opts.currency ?? "USD", effective.toISOString(), opts.expires?.toISOString() ?? null,
    JSON.stringify(opts.tiers ?? [{ from: "0", minorPerUnit: "0.000001" }]), opts.free ?? "0", opts.volumeGroup ?? null]);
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
    amount: "0.000102500000000000", free: "10.000000000000000000",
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
  const correction = { environment: input.environment, participantId: customer.id, eventId: retry.id, reconciliationRef: "invoice-row-1", amountMinor: "0.00013", currency: "USD" };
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

async function workspace(phoneNumber: string) {
  const user = await createUser(db, { phoneNumber, name: "Cost workspace owner", roles: ["merchant_owner"] });
  const ws = await createNeoWorkspace(db, { actorUserId: user.id, name: "Cost workspace", environment: "test" });
  return { workspaceId: ws.id, actorUserId: user.id, environment: "test" as const };
}

test("concurrent WhatsApp workspaces count shared volume and price billed messages in full", async () => {
  const [a, b] = [await workspace("+2348030517002"), await workspace("+2348030517003")];
  await addRate("whatsapp-utility", { provider: "meta", product: "whatsapp", model: "", operation: "send",
    market: "ZZ", category: "utility", unit: "message" }, date,
  { free: "1", currency: "NGN", tiers: [{ from: "0", minorPerUnit: "25" }] });
  const input = { provider: "meta", market: "ZZ", occurredAt: date, sourceOperationId: "notify", attemptId: "one",
    billing: "billable" as const, category: "utility" as const, outcome: "success" as const, volumeAccount: "meta-fixture" };
  const [first, second] = await Promise.all([
    recordWhatsAppCost(db, { ...input, ...a, receiptRef: "notification-a" }),
    recordWhatsAppCost(peer, { ...input, ...b, receiptRef: "notification-b" }),
  ]);
  assert.deepEqual([first.amount_minor, second.amount_minor], ["25.000000000000000000", "25.000000000000000000"]);
  assert.equal(Number((await db.queryOne<{ quantity: string }>(
    "SELECT quantity FROM neo_cost_volumes WHERE bucket_key LIKE '%meta-fixture%'"))!.quantity), 2);
  await assert.rejects(recordWhatsAppCost(db, { ...input, ...a, attemptId: "different", receiptRef: "notification-b" }), { code: "23505" });
  assert.equal((await recordWhatsAppCost(db, { ...input, ...a, receiptRef: "notification-a" })).id, first.id);
  assert.equal((await recordWhatsAppCost(db, { ...input, ...a, occurredAt: next, attemptId: "next-month" })).amount_minor, "25.000000000000000000");
});

test("metered model settlements price cached input independently and leave unknown outcomes pending", async () => {
  const { workspaceId, actorUserId } = await workspace("+2348030517004");
  for (const [category, minorPerUnit] of [["input", "2"], ["cached_input", "0.2"], ["output", "4"]]) {
    await addRate(`model-${category}`, { provider: "model-fixture", category }, date, { currency: "NGN",
      tiers: [{ from: "0", minorPerUnit }] });
  }
  const input = { workspaceId, participantId: actorUserId, sourceOperationId: "model-call", correlationId: "turn",
    provider: "model-fixture", model: key.model, operation: key.operation, occurredAt: date };
  await recordModelCost(db, { ...input, outcome: "actual", usage: { inputTokens: 20, cachedInputTokens: 10, outputTokens: 1 } });
  await recordModelCost(db, { ...input, sourceOperationId: "unknown-call", outcome: "provider_failed" });
  assert.deepEqual(await db.queryOne(`SELECT sum(ngn_minor) AS amount,sum(avoided_ngn_minor) AS saved,count(*) FILTER (WHERE state='pending')::int AS pending
    FROM neo_cost_events WHERE workspace_id=$1`, [workspaceId]), { amount: "26.000000000000000000", saved: "18.000000000000000000", pending: 1 });
});

test("shared allocation versions carry exact native and NGN remainders", async () => {
  const a = await workspace("+2348030517005");
  const b = await workspace("+2348030517006");
  const source = await recordCost(db, { ...key, environment: "test", provider: "shared-fixture", sourceOperationId: "shared", attemptId: "one",
    capability: "discovery", occurredAt: date, quantity: "1", outcome: "success", evidence: "actual", disposition: "overhead",
    observed: { amountMinor: "1", currency: "NGN" } });
  const input = { environment: "test" as const, rootEventId: source.id, expectedVersion: 0,
    basis: "equal" as const, recipients: [a, b], unallocatedWeight: 1 };
  assert.deepEqual(await allocateCost(db, input), { version: 1,
    allocated_minor: "0.666666666666666666", unallocated_minor: "0.333333333333333334",
    allocated_ngn_minor: "0.666666666666666666", unallocated_ngn_minor: "0.333333333333333334" });
  await assert.rejects(allocateCost(db, input), /source or version/);
  const weighted = await allocateCost(db, { ...input, expectedVersion: 1, basis: "weighted", unallocatedWeight: 0,
    recipients: [{ ...a, weight: 3 }, { ...b, weight: 1 }] });
  assert.equal(weighted.unallocated_minor, "0.000000000000000000");
  assert.equal(weighted.allocated_minor, "1.000000000000000000");
});

test("budget holds serialize concurrent last-capacity attempts, survive a new period and settle from actual evidence", async () => {
  const owner = await workspace("+2348030517007");
  const separate = await workspace("+2348030517008");
  const policy = crypto.randomUUID();
  await db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,provider,period,effective_at,soft_ngn_minor,hard_ngn_minor)
    VALUES ($1,$2,'test','fixture','month',$3,80,100)`, [policy, owner.workspaceId, date.toISOString()]);
  const base = { ...owner, ...key, capability: "discovery", sourceOperationId: "bounded", occurredAt: date,
    estimateNgnMinor: "100" };
  const race = await Promise.all([
    reserveOperatingCost(db, { ...base, attemptId: "first" }),
    reserveOperatingCost(peer, { ...base, attemptId: "second" }),
  ]);
  assert.deepEqual(race.map(({ kind }) => kind).sort(), ["paused", "reserved"]);
  const winner = race[0].kind === "reserved" ? "first" : "second";
  const allowed = race.find((decision) => decision.kind === "reserved");
  assert.deepEqual(allowed?.softLimitIds, [policy]);
  assert.equal((await reserveOperatingCost(db, { ...base, attemptId: winner })).kind, "replay");
  assert.equal((await reserveOperatingCost(peer, { ...base, ...separate, attemptId: "isolated",
    estimateNgnMinor: null })).kind, "unlimited");
  assert.equal((await reserveOperatingCost(db, { ...base, attemptId: "missing", estimateNgnMinor: null })).kind, "paused");
  const pending = await settleOperatingCost(db, { ...base, attemptId: winner, quantity: null,
    evidence: "pending", outcome: "unknown" });
  assert.equal((await reserveOperatingCost(peer, { ...base, attemptId: "next-month", occurredAt: next })).kind, "paused");
  await adjustCost(db, { ...owner, eventId: pending.id, reconciliationRef: "budget-invoice", currency: "NGN", amountMinor: "105" });
  assert.equal(await reconcileOperatingReservation(db, { ...base, attemptId: winner }), true);
  assert.equal(await reconcileOperatingReservation(db, { ...base, attemptId: winner }), false);
  assert.equal((await reserveOperatingCost(db, { ...base, attemptId: "oct-overrun", estimateNgnMinor: "1" })).kind, "paused");
  // The overrun was dispatched just now, so it also holds the current month until the dispatch is dated in October.
  const later = { ...base, attemptId: "next-month", occurredAt: next };
  assert.equal((await reserveOperatingCost(db, later)).kind, "paused");
  await db.execute("UPDATE neo_cost_reservations SET reserved_at=$1 WHERE workspace_id=$2", [date.toISOString(), owner.workspaceId]);
  assert.equal((await reserveOperatingCost(db, later)).kind, "reserved");
});

test("all 40 supplied prices import unchanged and unknown prices can never become free", async () => {
  const records = JSON.parse(await readFile(new URL("../../../docs/neo-core/0517-provider-pricing.json", import.meta.url), "utf8"));
  assert.equal(records.length, 40);
  assert.equal(await loadProviderPricing(db, records), 40);
  await loadProviderPricing(db, records);
  const imported = await db.query<{ source_record: unknown }>("SELECT DISTINCT source_record FROM neo_cost_rates WHERE source_record IS NOT NULL");
  for (const record of records) assert.ok(imported.some((entry) => {
    try { assert.deepEqual(entry.source_record, record); return true; } catch { return false; }
  }));
  assert.equal(imported.length, 40);
  assert.equal(await db.queryOne("SELECT id FROM neo_cost_rates WHERE (confidence='unverified' OR source_record->>'unitPrice' IS NULL) AND source_record IS NOT NULL AND tiers IS NOT NULL"), undefined);
  const model = { ...key, provider: "openai", model: "gpt-5.6-luna", operation: "usage" };
  const verified = new Date("2026-12-24T12:00:00Z");
  const cached = await findCostRate(db, model, verified);
  assert.ok(cached);
  assert.equal(cached.context_threshold, "272,000");
  assert.equal((await priceCostQuantity(db, cached, "1000000")).amount, "2.000000000000000000");
  const long = await findCostRate(db, { ...model, operation: "usage-long-context" }, verified);
  assert.equal((await priceCostQuantity(db, long!, "1000000")).amount, "4.000000000000000000");
  assert.equal(await findCostRate(db, { ...model, model: "not-in-list" }, verified), undefined);
  assert.equal(await findCostRate(db, { ...model, provider: "deepseek", model: "deepseek-chat", category: "model_usage" }, verified), undefined);
  assert.equal(await findCostRate(db, model, new Date("2026-12-23T23:59:59Z")), undefined);
  const wa = { provider: "meta", product: "whatsapp", operation: "send", unit: "message", market: "NG" };
  const utility = await findCostRate(db, { ...wa, category: "utility" }, verified);
  assert.deepEqual(await priceCostQuantity(db, utility!, "2", "99999"), { amount: "1.310000000000000000", free: "0.000000000000000000" });
  const service = await findCostRate(db, { ...wa, category: "service" }, verified);
  assert.equal((await priceCostQuantity(db, service!, "2", "999")).amount, "0.670000000000000000");
});

test("custom native quantities retain large byte counts and fractional execution time", async () => {
  for (const [unit, quantity, stored] of [
    ["byte", "9007199254740993", "9007199254740993.000000000000000000"],
    ["second", "0.000000000000000001", "0.000000000000000001"],
    ["gb_second", "1.25", "1.250000000000000000"],
    ["request", "3", "3.000000000000000000"],
  ]) {
    const event = await recordCost(db, { ...key, unit, quantity, provider: "fixture-native", environment: "test",
      sourceOperationId: "native-usage", attemptId: unit, capability: "usage", occurredAt: date, outcome: "success",
      evidence: "estimated", disposition: "overhead" });
    assert.equal(event.quantity, stored);
    assert.equal(event.amount_minor, null);
  }
});

test("late measured usage keeps its native quantity while currency pricing is missing", async () => {
  const input: CostInput = { ...key, provider: "fixture-late", environment: "test", sourceOperationId: "late-measurement",
    attemptId: "first", capability: "discovery", disposition: "overhead", occurredAt: date, quantity: null,
    evidence: "pending", outcome: "unknown" };
  const pending = await recordCost(db, input);
  const resolved = await recordCost(db, { ...input, quantity: "12", evidence: "actual", outcome: "failure",
    reconciliationRef: "provider-usage-12" }, true);
  assert.equal(pending.state, "pending");
  assert.equal(resolved.state, "missing");
  assert.equal(resolved.amount_minor, null);
  assert.equal(resolved.quantity, "12.000000000000000000");
  assert.equal((await db.queryOne<{ id: string }>("SELECT id FROM neo_current_cost_events WHERE root_id=$1", [pending.id]))?.id, resolved.id);
});

const reviewDate = new Date("2027-02-03T03:00:00Z");
async function reviewBudget(suffix: string) {
  const owner = await workspace(`+2348030517${suffix}`);
  const input = { ...owner, ...key, provider: "review-fixture", category: "read", capability: "discovery",
    sourceOperationId: "review", attemptId: "first", occurredAt: reviewDate, estimateNgnMinor: "90" };
  const enable = () => db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,period,effective_at,hard_ngn_minor)
    VALUES ($1,$2,'test','month',$3,100)`, [crypto.randomUUID(), owner.workspaceId, "2027-02-01"]);
  return { input, owner, enable };
}

test("H1 settled estimates and completed unpriced work release their holds", async () => {
  const { input, enable } = await reviewBudget("011");
  await enable();
  await reserveOperatingCost(db, input);
  await settleOperatingCost(db, { ...input, outcome: "success", quantity: "1", evidence: "estimated",
    observed: { currency: "NGN", amountMinor: "20" } });
  const second = { ...input, attemptId: "second", estimateNgnMinor: "80" };
  assert.equal((await reserveOperatingCost(db, second)).kind, "reserved");
  await settleOperatingCost(db, { ...second, outcome: "success", quantity: "2", evidence: "actual" });
  assert.equal(await db.queryOne("SELECT id FROM neo_cost_reservations WHERE workspace_id=$1 AND settled_at IS NULL", [input.workspaceId]), undefined);
});

test("H1 unconfigured work creates no hold", async () => {
  const { input } = await reviewBudget("012");
  await reserveOperatingCost(db, input);
  assert.equal(await db.queryOne("SELECT id FROM neo_cost_reservations WHERE workspace_id=$1", [input.workspaceId]), undefined);
});

test("H1 billing operators can release a stuck hold with an audited reason", async () => {
  const { input, owner, enable } = await reviewBudget("013");
  await enable();
  await reserveOperatingCost(db, input);
  assert.equal(await releaseOperatingReservation(db, { ...input, actorUserId: owner.actorUserId, reason: "provider_confirmed_no_charge" }), true);
  assert.equal((await db.queryOne<{ reason: string }>("SELECT release_reason AS reason FROM neo_cost_reservations WHERE workspace_id=$1", [input.workspaceId]))?.reason, "provider_confirmed_no_charge");
});

test("H2 an older operation timestamp cannot hide spend already committed this period", async () => {
  const { input, enable } = await reviewBudget("014");
  await enable();
  await recordCost(db, { ...input, outcome: "success", quantity: "1", evidence: "actual",
    observed: { currency: "NGN", amountMinor: "90" } });
  assert.equal((await reserveOperatingCost(db, { ...input, attemptId: "backdated",
    occurredAt: new Date("2027-02-02T03:00:00Z"), estimateNgnMinor: "11" })).kind, "paused");
});

test("M1 unpriced model usage blocks further work under a limit", async () => {
  const { input, enable } = await reviewBudget("015");
  await enable();
  await recordCost(db, { ...input, outcome: "success", quantity: "1", evidence: "actual" });
  const result = await reserveOperatingCost(db, { ...input, attemptId: "second" });
  assert.equal(result.kind, "paused");
});

test("M2 pending settlement becomes actual and closes the hold", async () => {
  const { input, enable } = await reviewBudget("016");
  await enable();
  await reserveOperatingCost(db, input);
  await settleOperatingCost(db, { ...input, outcome: "unknown", quantity: null, evidence: "pending" });
  const event = await settleOperatingCost(db, { ...input, outcome: "success", quantity: "1", evidence: "actual",
    observed: { currency: "NGN", amountMinor: "33" } });
  assert.equal(event.state, "actual");
  assert.equal(await db.queryOne("SELECT id FROM neo_cost_reservations WHERE workspace_id=$1 AND settled_at IS NULL", [input.workspaceId]), undefined);
});

test("M2 WhatsApp can reconcile a pending attempt with the same receipt", async () => {
  const { owner } = await reviewBudget("017");
  const input = { ...owner, provider: "meta", market: "ZZ", occurredAt: date, sourceOperationId: "wa-settle", attemptId: "one",
    category: "utility" as const, volumeAccount: "wa-settle", receiptRef: "same-wa-receipt" };
  await recordWhatsAppCost(db, { ...input, billing: "unknown", outcome: "unknown" });
  const actual = await recordWhatsAppCost(db, { ...input, billing: "billable", outcome: "success" });
  assert.equal(actual.state, "actual");
  assert.equal(actual.amount_minor, "25.000000000000000000");
  assert.equal((await recordWhatsAppCost(db, { ...input, billing: "billable", outcome: "success" })).id, actual.id);
});

test("M3 a late estimate keeps its estimate classification", async () => {
  const { input } = await reviewBudget("018");
  const pending = { ...input, outcome: "unknown", quantity: null, evidence: "pending" } as const;
  await recordCost(db, pending);
  assert.equal((await recordCost(db, { ...pending, outcome: "success", quantity: "1", evidence: "estimated",
    reconciliationRef: "late-estimate", observed: { currency: "NGN", amountMinor: "20" } }, true)).state, "estimated");
});

test("M5 verification and price changes append rate versions", async () => {
  const [record] = JSON.parse(await readFile(new URL("../../../docs/neo-core/0517-provider-pricing.json", import.meta.url), "utf8"));
  const verifiedAgain = { ...record, verifiedOn: "2026-12-25" };
  const revised = { ...verifiedAgain, unitPrice: "0.1234" };
  await loadProviderPricing(db, [record, verifiedAgain, revised, revised]);
  const versions = await db.query<{ id: string }>("SELECT id FROM neo_cost_rates WHERE provider='meta' AND market='NG' AND category='marketing'");
  assert.equal(versions.length, 3);
  const lookup = { provider: "meta", product: "whatsapp", operation: "send", category: "marketing", market: "NG", unit: "message" };
  const rate = await findCostRate(db, lookup, new Date("2026-12-26"));
  assert.ok(rate);
  assert.equal((await priceCostQuantity(db, rate, "1")).amount, "12.340000000000000000");
});

test("M6 sourced Firecrawl rates match the runtime key", async () => {
  const { firecrawlRateKey } = await import("../src/shared/costs/pricing");
  const rate = await findCostRate(db, firecrawlRateKey("scrape"), new Date("2026-12-26"));
  assert.ok(rate);
  assert.ok(Number(rate.monthly_free_units) > 0);
});

test("M7 next tier starts at gross volume including free units", async () => {
  const rate = await findCostRate(db, key, date);
  assert.ok(rate);
  assert.equal((await priceCostQuantity(db, rate, "1", "100")).amount, "0.000000500000000000");
});

test("L1 cost evidence rejects truncate even when requested with cascade", async () => {
  await db.transaction(async (tx) => {
    await tx.execute("TRUNCATE neo_cost_events CASCADE");
    assert.fail("Immutable cost events were truncated.");
  }).catch((error) => { assert.equal(error.code, "23514"); });
});

test("M2 an unpriced completion can replay and later settle with a verified amount", async () => {
  const { input, enable } = await reviewBudget("019");
  await enable();
  await reserveOperatingCost(db, input);
  await settleOperatingCost(db, { ...input, outcome: "unknown", quantity: null, evidence: "pending" });
  const completion = { ...input, outcome: "success", quantity: null, evidence: "missing" } as const;
  const missing = await settleOperatingCost(db, completion);
  assert.equal(missing.state, "missing");
  assert.equal((await settleOperatingCost(db, completion)).id, missing.id);
  assert.equal(await db.queryOne("SELECT id FROM neo_cost_reservations WHERE workspace_id=$1 AND settled_at IS NULL", [input.workspaceId]), undefined);
  const actual = await settleOperatingCost(db, { ...completion, quantity: "2", evidence: "actual",
    observed: { amountMinor: "30", currency: "NGN" } });
  assert.equal(actual.state, "actual");
  assert.equal(actual.amount_minor, "30.000000000000000000");
});

const repair = (provider: string): CostInput => ({ ...key, environment: "test", provider, category: "read",
  sourceOperationId: provider, attemptId: "one", capability: "discovery", disposition: "overhead", occurredAt: date,
  quantity: "2", outcome: "success", evidence: "actual" });
const ngn = (minorPerUnit: string) => ({ currency: "NGN", tiers: [{ from: "0", minorPerUnit }] });

test("N2 a receipt first seen on an unpriced revision still settles once the rate loads", async () => {
  const input = repair("n2-receipt");
  await recordCost(db, { ...input, quantity: null, outcome: "unknown", evidence: "pending" });
  const done = { ...input, receiptRef: "n2-receipt-line" };
  assert.equal((await recordCost(db, done, true)).state, "missing");
  const owner = await workspace("+2348030517030");
  const message = { ...owner, provider: "meta", market: "YY", occurredAt: date, sourceOperationId: "n2-wa", attemptId: "one",
    category: "utility" as const, volumeAccount: "n2-wa", outcome: "success" as const };
  await recordWhatsAppCost(db, { ...message, billing: "unknown", outcome: "unknown" });
  const billable = { ...message, billing: "billable" as const, receiptRef: "n2-wa-line" };
  assert.equal((await recordWhatsAppCost(db, billable)).state, "missing");
  await addRate("n2-receipt-rate", { provider: "n2-receipt", category: "read" }, date, ngn("5"));
  await addRate("n2-wa-rate", { provider: "meta", product: "whatsapp", model: "", operation: "send", market: "YY",
    category: "utility", unit: "message" }, date, ngn("25"));
  const actual = await recordCost(db, done, true);
  assert.equal(actual.amount_minor, "10.000000000000000000");
  assert.equal((await recordCost(db, done, true)).id, actual.id);
  const sent = await recordWhatsAppCost(db, billable);
  assert.equal(sent.amount_minor, "25.000000000000000000");
  assert.equal((await recordWhatsAppCost(db, billable)).id, sent.id);
});

test("N2 one reconciliation reference can report a charge unpriced and then actual", async () => {
  const observed = { currency: "NGN", amountMinor: "9" };
  const first = { ...repair("n2-reference"), reconciliationRef: "n2-line" };
  assert.equal((await recordCost(db, first)).state, "missing");
  const priced = await recordCost(db, { ...first, observed }, true);
  assert.equal(priced.amount_minor, "9.000000000000000000");
  assert.equal((await recordCost(db, { ...first, observed }, true)).id, priced.id);

  const later = { ...repair("n2-reference-later"), reconciliationRef: "n2-later-line" };
  await recordCost(db, { ...later, reconciliationRef: undefined, quantity: null, outcome: "unknown", evidence: "pending" });
  assert.equal((await recordCost(db, later, true)).state, "missing");
  assert.equal((await recordCost(db, { ...later, observed }, true)).amount_minor, "9.000000000000000000");
});

test("N2 a final result replaces an unknown estimate and closes its hold", async () => {
  const { input, enable } = await reviewBudget("031");
  await enable();
  await reserveOperatingCost(db, input);
  const estimate = await settleOperatingCost(db, { ...input, outcome: "unknown", quantity: "1", evidence: "estimated",
    observed: { currency: "NGN", amountMinor: "50" } });
  assert.equal(estimate.state, "estimated");
  const actual = await settleOperatingCost(db, { ...input, outcome: "success", quantity: "1", evidence: "actual",
    observed: { currency: "NGN", amountMinor: "20" } });
  assert.equal(actual.amount_minor, "20.000000000000000000");
  assert.equal(await db.queryOne("SELECT id FROM neo_cost_reservations WHERE workspace_id=$1 AND settled_at IS NULL", [input.workspaceId]), undefined);
  // A finished estimate only changes through an explicit adjustment.
  const done = { ...input, attemptId: "completed-estimate", outcome: "success" as const, quantity: "1", evidence: "estimated" as const,
    observed: { currency: "NGN", amountMinor: "5" } };
  const completed = await settleOperatingCost(db, done);
  assert.equal((await settleOperatingCost(db, { ...done, evidence: "actual", observed: { currency: "NGN", amountMinor: "6" } })).id, completed.id);
});

const tiered = { currency: "NGN", free: "10", volumeGroup: undefined as string | undefined,
  tiers: [{ from: "0", minorPerUnit: "2" }, { from: "20", minorPerUnit: "1" }] };

test("N4 usage recorded before a rate exists still consumes the free allowance and tiers", async () => {
  const input = { ...repair("n4-volume"), volumeAccount: "n4-account", quantity: "8" };
  assert.equal((await recordCost(db, input)).state, "missing");
  await addRate("n4-rate", { provider: "n4-volume", category: "read" }, date, tiered);
  // 8 units are already used, so only 2 of these 8 are free.
  const later = await recordCost(db, { ...input, attemptId: "two" });
  assert.equal(later.free_quantity, "2.000000000000000000");
  assert.equal(later.amount_minor, "12.000000000000000000");
  // The earlier line keeps its original position, and resolving it does not count it twice.
  const earlier = await recordCost(db, input, true);
  assert.equal(earlier.free_quantity, "8.000000000000000000");
  assert.equal(earlier.amount_minor, "0.000000000000000000");
  const third = await recordCost(db, { ...input, attemptId: "three", quantity: "4" });
  assert.equal(third.free_quantity, "0.000000000000000000");
  assert.equal(third.amount_minor, "8.000000000000000000");
});

test("N4 unpriced usage counts toward a shared volume group once the rates load", async () => {
  const input = { ...repair("n4-group"), volumeAccount: "n4-group-account", quantity: "6" };
  await recordCost(db, { ...input, operation: "scrape", sourceOperationId: "n4-group-a" });
  await recordCost(db, { ...input, operation: "crawl", sourceOperationId: "n4-group-b" });
  for (const operation of ["scrape", "crawl"]) {
    await addRate(`n4-group-${operation}`, { provider: "n4-group", category: "read", operation }, date,
      { ...tiered, volumeGroup: "n4-shared" });
  }
  const later = await recordCost(db, { ...input, operation: "scrape", sourceOperationId: "n4-group-c" });
  assert.equal(later.free_quantity, "0.000000000000000000");
  assert.equal(later.amount_minor, "12.000000000000000000");
  // Order between two unpriced members of a group is unknown, so neither is repriced from the rate card.
  assert.equal((await recordCost(db, { ...input, operation: "scrape", sourceOperationId: "n4-group-a" }, true)).state, "missing");
});

test("N4 settling an unknown estimate counts only the final quantity", async () => {
  await addRate("n4-estimate-rate", { provider: "n4-estimate", category: "read" }, date, tiered);
  const input = { ...repair("n4-estimate"), volumeAccount: "n4-estimate-account", quantity: "8" };
  await recordCost(db, { ...input, outcome: "unknown", evidence: "estimated" });
  const final = await recordCost(db, { ...input, quantity: "4" }, true);
  assert.equal(final.free_quantity, "4.000000000000000000");
  assert.equal((await recordCost(db, { ...input, attemptId: "two" })).free_quantity, "6.000000000000000000");
  await adjustCost(db, { environment: "test", eventId: (await db.queryOne<{ id: string }>(
    "SELECT id FROM neo_cost_events WHERE source_operation_id='n4-estimate' AND attempt_id='one' AND corrects_id IS NULL"))!.id,
    reconciliationRef: "n4-invoice", amountMinor: "0", currency: "NGN", quantity: "0" });
  // The adjustment returned 4 units, leaving 8 ahead of this line: 2 free and 6 paid.
  assert.equal((await recordCost(db, { ...input, attemptId: "three", quantity: "8" })).amount_minor, "12.000000000000000000");
});

const release = (input: Awaited<ReturnType<typeof reviewBudget>>["input"], reason = "provider_confirmed_no_charge") =>
  releaseOperatingReservation(db, { ...input, reason });
const reportWindow = { period: "custom" as const, from: new Date("2027-02-01"), until: new Date("2027-03-01"), asOf: new Date("2040-01-01") };

test("N1 releasing an unknown attempt frees the limit and keeps its evidence", async () => {
  const { input, owner, enable } = await reviewBudget("041");
  await enable();
  await reserveOperatingCost(db, input);
  await settleOperatingCost(db, { ...input, outcome: "unknown", quantity: null, evidence: "pending" });
  const next = { ...input, attemptId: "second" };
  assert.equal((await reserveOperatingCost(db, next)).kind, "paused");
  const outsider = await workspace("+2348030517042");
  await assert.rejects(releaseOperatingReservation(db, { ...input, actorUserId: outsider.actorUserId, reason: "not_mine" }));
  assert.equal(await release(input), true);
  assert.equal(await release(input), false);
  assert.equal((await reserveOperatingCost(db, next)).kind, "reserved");
  const report = await readOperatingCostReport(db, { ...owner, ...reportWindow });
  assert.equal(report.totals.pending, 1);
  assert.equal(report.reservations.held, 1);
  // Unpriced evidence that arrives after the decision needs a new one.
  await settleOperatingCost(db, { ...next, outcome: "success", quantity: "1", evidence: "actual",
    observed: { currency: "NGN", amountMinor: "1" } });
  await settleOperatingCost(db, { ...input, outcome: "success", quantity: "3", evidence: "actual" });
  assert.equal((await reserveOperatingCost(db, { ...input, attemptId: "third", estimateNgnMinor: "1" })).kind, "paused");
  assert.equal(await release(input, "invoice_pending"), true);
  assert.equal((await reserveOperatingCost(db, { ...input, attemptId: "third", estimateNgnMinor: "1" })).kind, "reserved");
});

test("N5 an operator can clear a failed model call that never held capacity", async () => {
  const { input, owner, enable } = await reviewBudget("043");
  await enable();
  await recordModelCost(db, { workspaceId: owner.workspaceId, participantId: owner.actorUserId, sourceOperationId: "failed-model-call",
    correlationId: "turn", provider: "openai", model: "fixture-model", operation: "plan", occurredAt: reviewDate, outcome: "provider_failed" });
  assert.equal((await reserveOperatingCost(db, input)).kind, "paused");
  const attempt = { ...owner, sourceOperationId: "failed-model-call", attemptId: "model-reservation", category: "model_usage" };
  assert.equal(await releaseOperatingReservation(db, { ...attempt, reason: "provider_confirmed_no_charge" }), true);
  assert.equal((await reserveOperatingCost(db, input)).kind, "reserved");
  const report = await readOperatingCostReport(db, { ...owner, ...reportWindow });
  assert.equal(report.totals.pending, 1);
  assert.equal(report.reservations.held, 1);
  assert.deepEqual(await db.queryOne(`SELECT release_reason,released_by_user_id FROM neo_cost_reservations
    WHERE source_operation_id='failed-model-call'`), { release_reason: "provider_confirmed_no_charge", released_by_user_id: owner.actorUserId });
});

test("N3 a metering gap pauses the limits it can affect until an operator resolves it", async () => {
  const { input, owner } = await reviewBudget("045");
  const limit = (capability: string, soft: string | null, hard: string | null) => db.execute(`INSERT INTO neo_cost_budget_limits
    (id,workspace_id,environment,capability,period,effective_at,soft_ngn_minor,hard_ngn_minor)
    VALUES ($1,$2,'test',$3,'month','2027-02-01',$4,$5)`, [crypto.randomUUID(), owner.workspaceId, capability, soft, hard]);
  await limit("discovery", null, "1000");
  await limit("planner", "1000", null);
  const gap = (capability: string) => db.transaction((tx) => observeOperatingCost(tx, { ...owner, source: "fixture", capability,
    sourceOperationId: `${capability}-gap`, occurredAt: reviewDate }, async () => { throw new Error("Synthetic observation failure."); }));
  await gap("planner");
  assert.equal((await reserveOperatingCost(db, input)).kind, "reserved");
  const planner = { ...input, attemptId: "planner", capability: "planner" };
  assert.equal((await reserveOperatingCost(db, planner)).kind, "paused");
  const resolution = { ...owner, source: "fixture", sourceOperationId: "planner-gap", reason: "provider_confirmed_no_charge" };
  const outsider = await workspace("+2348030517046");
  await assert.rejects(resolveMeteringGap(db, { ...resolution, actorUserId: outsider.actorUserId }));
  assert.equal(await resolveMeteringGap(db, resolution), true);
  assert.equal(await resolveMeteringGap(db, resolution), false);
  assert.equal((await reserveOperatingCost(db, planner)).kind, "reserved");
  assert.equal((await readOperatingCostReport(db, { ...owner, ...reportWindow })).meteringGaps, 1);
});

test("N7 the last import of a price wins, including a return to an earlier one", async () => {
  const record = { provider: "n7-provider", product: "api", model: "", operation: "call", market: "global", billingCategory: "read",
    unit: "request", currency: "NGN", unitPrice: "1", tiers: [], freeAllowance: null, effectiveFrom: "2026-10-01",
    effectiveTo: null, sourceUrl: "https://pricing.example.test/n7", verifiedOn: "2026-10-01", confidence: "verified" };
  const changed = { ...record, unitPrice: "2", verifiedOn: "2026-10-02" };
  const price = async () => (await priceCostQuantity(db, (await findCostRate(db, { provider: "n7-provider", product: "api",
    operation: "call", market: "global", category: "read", unit: "request" }, next))!, "1")).amount;
  for (const [imported, amount] of [[record, "100"], [changed, "200"], [record, "100"], [changed, "200"]] as const) {
    await loadProviderPricing(db, [imported]);
    await loadProviderPricing(db, [imported]);
    assert.equal(await price(), `${amount}.000000000000000000`);
  }
  assert.deepEqual(await db.queryOne("SELECT count(*)::int AS count FROM neo_cost_rates WHERE provider='n7-provider'"), { count: 4 });
});

test("N7 work dated before a limit began but dispatched after it is limited", async () => {
  const { input, owner } = await reviewBudget("047");
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  await db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,period,effective_at,hard_ngn_minor)
    VALUES ($1,$2,'test','month',$3,100)`, [crypto.randomUUID(), owner.workspaceId, ago(1).toISOString()]);
  const backdated = { ...input, occurredAt: ago(48), estimateNgnMinor: "90" };
  assert.equal((await reserveOperatingCost(db, { ...backdated, estimateNgnMinor: "101" })).kind, "paused");
  assert.equal((await reserveOperatingCost(db, backdated)).kind, "reserved");
  await settleOperatingCost(db, { ...backdated, outcome: "success", quantity: "1", evidence: "actual",
    observed: { currency: "NGN", amountMinor: "90" } });
  assert.equal((await reserveOperatingCost(db, { ...backdated, attemptId: "second", estimateNgnMinor: "11" })).kind, "paused");
  assert.equal((await reserveOperatingCost(db, { ...backdated, attemptId: "third", estimateNgnMinor: "10" })).kind, "reserved");
});

test("R1 a new version of a limit keeps the backdated spend already dispatched in its period", async () => {
  const { input, owner } = await reviewBudget("049");
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  const limit = (at: Date | string) => db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,period,effective_at,hard_ngn_minor)
    VALUES ($1,$2,'test','day',$3,100)`, [crypto.randomUUID(), owner.workspaceId, new Date(at).toISOString()]);
  await limit(ago(1));
  const backdated = { ...input, occurredAt: ago(48), estimateNgnMinor: "90" };
  await reserveOperatingCost(db, backdated);
  await settleOperatingCost(db, { ...backdated, outcome: "success", quantity: "1", evidence: "actual",
    observed: { currency: "NGN", amountMinor: "90" } });
  // Stamp the new version with the database clock, after the first dispatch.
  await limit((await db.queryOne<{ at: Date }>("SELECT clock_timestamp() AS at"))!.at);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await reserveOperatingCost(db, { ...backdated, attemptId: "second" })).kind, "paused");
  assert.equal((await reserveOperatingCost(db, { ...backdated, attemptId: "third", occurredAt: new Date() })).kind, "paused");
});

test("R1 a backdated dispatch needs room in the current period too, in either order", async () => {
  for (const [suffix, hours] of [["060", [0, 48]], ["061", [48, 0]]] as const) {
    const { input, owner } = await reviewBudget(suffix);
    const ago = (value: number) => new Date(Date.now() - value * 3_600_000);
    await db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,period,effective_at,hard_ngn_minor)
      VALUES ($1,$2,'test','day',$3,100)`, [crypto.randomUUID(), owner.workspaceId, ago(720).toISOString()]);
    const dispatch = async (attemptId: string, age: number) => (await reserveOperatingCost(db,
      { ...input, attemptId, occurredAt: ago(age), estimateNgnMinor: "100" })).kind;
    assert.equal(await dispatch("first", hours[0]), "reserved");
    assert.equal(await dispatch("second", hours[1]), "paused");
    assert.equal(await dispatch("third", 72), "paused");
  }
});

test("R1 a new version of a limit keeps the cap on an earlier period's spend", async () => {
  const { input, owner } = await reviewBudget("062");
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
  const limit = (at: Date) => db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,period,effective_at,hard_ngn_minor)
    VALUES ($1,$2,'test','day',$3,100)`, [crypto.randomUUID(), owner.workspaceId, at.toISOString()]);
  await limit(ago(720));
  const earlier = { ...input, occurredAt: ago(72) };
  await settleOperatingCost(db, { ...earlier, attemptId: "spent", outcome: "success", quantity: "1", evidence: "actual",
    observed: { currency: "NGN", amountMinor: "100" } });
  const dispatch = async (attemptId: string) => (await reserveOperatingCost(db,
    { ...earlier, attemptId, estimateNgnMinor: "5" })).kind;
  assert.equal(await dispatch("before"), "paused");
  await limit(ago(0));
  assert.equal(await dispatch("after"), "paused");
});

const allowance = { currency: "NGN", free: "10", tiers: [{ from: "0", minorPerUnit: "5" }] };
async function metered(provider: string) {
  await addRate(`${provider}-rate`, { provider, category: "read" }, date, allowance);
  const input = { ...repair(provider), volumeAccount: `${provider}-account` };
  const line = (attemptId: string, quantity: string) => recordCost(db, { ...input, attemptId, quantity });
  const adjust = (eventId: string, quantity: string | undefined, amountMinor: string) => adjustCost(db,
    { environment: "test", eventId, reconciliationRef: `${provider}-${eventId}`, currency: "NGN", amountMinor, quantity });
  const reprice = (attemptId: string, quantity: string) => repriceCost(db, { ...input, attemptId, quantity }, quantity);
  return { input, line, adjust, reprice };
}

test("R2 a correction is repriced only when the line's position is still known", async () => {
  const small = await metered("r2-latest");
  const first = await small.line("a", "5");
  await small.line("b", "4");
  await small.adjust(first.id, "3", "0");
  // Three units are ahead of the last line now, so seven of its nine are free.
  assert.equal((await small.reprice("b", "9"))?.amountMinor, "10.000000000000000000");
  await small.line("c", "2");
  assert.equal(await small.reprice("b", "9"), undefined);
  // Past the allowance when it was priced, but an earlier line has since given units back.
  const large = await metered("r2-returned");
  const earlier = await large.line("a", "12");
  await large.line("b", "4");
  await large.line("c", "2");
  await large.adjust(earlier.id, "3", "0");
  assert.equal(await large.reprice("b", "9"), undefined);
});

test("R3 an adjustment to a line that was never counted takes its share of the allowance", async () => {
  const pending = await metered("r3-pending");
  const open = await recordCost(db, { ...pending.input, quantity: null, outcome: "unknown", evidence: "pending" });
  await pending.adjust(open.id, "8", "0");
  assert.equal((await pending.line("next", "4")).amount_minor, "10.000000000000000000");

  const waived = await metered("r3-waived");
  const free = await recordCost(db, { ...waived.input, quantity: "8", evidence: "non_billable" });
  await waived.adjust(free.id, undefined, "40");
  assert.equal((await waived.line("next", "4")).amount_minor, "10.000000000000000000");

  // Confirming a waiver at zero consumes nothing.
  const confirmed = await metered("r3-confirmed");
  const zero = await recordCost(db, { ...confirmed.input, quantity: "8", evidence: "non_billable" });
  await confirmed.adjust(zero.id, undefined, "0");
  assert.equal((await confirmed.line("next", "4")).amount_minor, "0.000000000000000000");
});

test("R4 a second release leaves earlier report cutoffs unchanged", async () => {
  const { input: base, owner } = await reviewBudget("050");
  const input = { ...base, occurredAt: date };
  await db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,period,effective_at,hard_ngn_minor)
    VALUES ($1,$2,'test','month','2026-10-01',100)`, [crypto.randomUUID(), owner.workspaceId]);
  await reserveOperatingCost(db, input);
  await settleOperatingCost(db, { ...input, outcome: "unknown", quantity: null, evidence: "pending" });
  await release(input);
  // The cutoff comes back in milliseconds, so it must not share one with the release.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const between = (await db.queryOne<{ at: Date }>("SELECT clock_timestamp() AS at"))!.at;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await settleOperatingCost(db, { ...input, outcome: "success", quantity: "3", evidence: "actual" });
  assert.equal(await release(input, "invoice_pending"), true);
  const report = await readOperatingCostReport(db, { ...owner, period: "custom", from: date, until: next, asOf: new Date(between) });
  assert.equal(report.reservations.held, 0);
});
