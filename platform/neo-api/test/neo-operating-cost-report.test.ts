import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { createNeoTask, settleNeoTask } from "../src/neo-core/tasks";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { reserveOperatingCost, resolveMeteringGap } from "../src/shared/costs/budgets";
import { adjustCost, recordCost, type CostInput } from "../src/shared/costs/events";
import { allocateCost } from "../src/shared/costs/allocation";
import { observeOperatingCost } from "../src/shared/costs/metering";
import { readOperatingCostReport } from "../src/shared/costs/reports";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { postJournalTransaction, reverseJournalTransaction } from "../src/shared/finance/ledger";

const db = openTestDatabase();
before(() => runMigrations(db));
after(() => db.close());
const date = new Date("2026-10-01T02:03:00Z");
const next = new Date("2026-11-01T00:00:00Z");

async function workspace(phoneNumber: string) {
  const user = await createUser(db, { phoneNumber, name: "Cost report owner", roles: ["merchant_owner"] });
  const ws = await createNeoWorkspace(db, { actorUserId: user.id, name: "Cost report workspace", environment: "test" });
  return { workspaceId: ws.id, actorUserId: user.id, environment: "test" as const };
}

test("reports reconcile real revenue and failed work to completed tasks, distinguishing missing, zero and negative", async () => {
  const owner = await workspace("+2348030517009");
  const foreign = await workspace("+2348030517010");
  const task = await createNeoTask(db, { ...owner, kind: "workspace" }, {
    purpose: "paid_discovery", requestId: "cost-report-task", definition: { version: 1, completion: { kind: "verified_fact" } },
  }, date.toISOString());
  const base = { taskId: task.id, expectedAncestorEpochs: [] };
  const started = await settleNeoTask(db, { ...base, requestId: "start", expectedVersion: task.version,
    action: { operation: "start" } }, date.toISOString());
  await db.execute(`INSERT INTO neo_task_evidence (task_id,id,kind,execution_epoch,received_at,provider_occurred_at,ancestor_epochs)
    VALUES ($1,'completion-proof','completion',$2,$3,$3,'[]')`, [task.id, started.epoch, date.toISOString()]);
  await settleNeoTask(db, { ...base, requestId: "complete", expectedVersion: started.version,
    action: { operation: "complete", evidence: { kind: "completion", id: "completion-proof" } } }, date.toISOString());
  const cost: CostInput = { ...owner, product: "discovery", operation: "read", market: "NG", category: "call", unit: "request", participantId: owner.actorUserId, taskId: task.id, provider: "report-a",
    sourceOperationId: "paid-discovery", attemptId: "first", capability: "job_discovery", budgetCategory: "discovery_browser", correlationId: "bench-job-monthly-v1", occurredAt: date,
    quantity: "1", evidence: "actual", outcome: "failure", observed: { currency: "NGN", amountMinor: "100" } };
  await recordCost(db, cost);
  await recordCost(db, { ...cost, provider: "report-b", attemptId: "second", outcome: "success",
    retry: true, avoidedNgnMinor: "10", observed: { currency: "NGN", amountMinor: "200" } });
  await assert.rejects(recordCost(db, { ...cost, ...foreign, participantId: foreign.actorUserId }), /Invalid cost task/);
  const asOf = new Date("2040-01-01T05:00:00Z");
  const params = { ...owner, period: "custom" as const, from: new Date("2026-10-01T00:00:00Z"), until: next, asOf };
  await db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,budget_category,period,effective_at,soft_ngn_minor,hard_ngn_minor)
    VALUES ($1,$2,'test','discovery_browser','month',$3,320,330)`,
  [crypto.randomUUID(), owner.workspaceId, params.from.toISOString()]);
  assert.equal((await reserveOperatingCost(db, { ...cost, sourceOperationId: "pending-search", attemptId: "pending",
    estimateNgnMinor: "25" })).kind, "reserved");
  const query = () => readOperatingCostReport(db, params);
  const missing = await query();
  assert.equal(missing.economics.completions, 1);
  assert.equal(missing.economics.recognisedRevenueNgnMinor, null);
  assert.equal(missing.economics.tasksMissingRevenue, 1);
  assert.equal(missing.economics.contributionNgnMinor, null);
  assert.equal(missing.totals.failureNgnMinor, "100.000000000000000000");
  assert.equal(missing.totals.retryNgnMinor, "200.000000000000000000");
  assert.equal(missing.totals.avoidedNgnMinor, "10.000000000000000000");
  assert.equal(missing.reservations.reservedNgnMinor, "25.000000000000000000");
  assert.equal(missing.budgetTargets[0].category, "discovery_browser");
  const filtered = await readOperatingCostReport(db, { ...params, capability: "job_discovery", correlationId: "bench-job-monthly-v1" });
  assert.equal(filtered.economics.completions, 1);
  assert.equal(filtered.totals.ngnMinor, "300.000000000000000000");
  const unrelated = await readOperatingCostReport(db, { ...params, correlationId: "another-journey" });
  assert.equal(unrelated.economics.completions, 0);
  assert.equal(unrelated.reservations.held, 0);
  assert.equal(missing.groups.filter(({ group }) => group === "provider").length, 2);

  const revenue = { ownerType: "platform", ownerId: "neo", currency: "NGN", accountCode: "neo_service_revenue",
    accountClass: "revenue", normalSide: "credit" } as const;
  const clearing = { ...revenue, accountCode: "psp_clearing", accountClass: "asset", normalSide: "debit" } as const;
  const passThrough = { ...revenue, ownerType: "merchant", ownerId: "fixture-merchant", accountCode: "merchant_payable",
    accountClass: "liability" } as const;
  const journal = { transactionType: "cost_test", sourceType: "neo_task", sourceId: task.id,
    sourceEventId: "cost-fixture-posted", idempotencyKey: "cost-fixture-posted", policyVersion: "test", currency: "NGN",
    description: "Test evidence", occurredAt: date.toISOString(), entries: [
      { account: clearing, direction: "debit", amount: 110, memo: "Clearing" },
      { account: revenue, direction: "credit", amount: 40, memo: "Service revenue" },
      { account: passThrough, direction: "credit", amount: 70, memo: "Merchant funds" },
    ] } as const;
  const posted = await postJournalTransaction(db, { ...journal, entries: [...journal.entries] });
  await postJournalTransaction(db, { ...journal, entries: [...journal.entries] });
  await postJournalTransaction(db, { ...journal, entries: [...journal.entries], sourceType: "payment",
    sourceEventId: "unlinked-payment", idempotencyKey: "unlinked-payment" });
  const report = await query();
  assert.equal(report.economics.recognisedRevenueNgnMinor, "40");
  assert.equal(report.economics.contributionNgnMinor, "-260.000000000000000000");
  assert.equal(report.economics.marginPercent, "-650.000000");
  assert.equal(report.economics.costPerSuccessfulOutcomeNgnMinor, "300.000000000000000000");
  assert.equal(report.economics.medianSuccessfulOutcomeNgnMinor, "300.000000000000000000");
  assert.equal(report.economics.p95SuccessfulOutcomeNgnMinor, "300.000000000000000000");

  await reverseJournalTransaction(db, { ...journal, transactionId: posted.id, sourceType: "refund", sourceId: "test",
    sourceEventId: "cost-test-reversed", idempotencyKey: "cost-test-reversed", occurredAt: next.toISOString() });
  const zero = await readOperatingCostReport(db, { ...params, until: new Date("2026-12-01") });
  assert.equal(zero.economics.recognisedRevenueNgnMinor, "0");
  assert.equal((await readOperatingCostReport(db, { ...params, from: next, until: new Date("2026-12-01") })).economics.recognisedRevenueNgnMinor, "-40");
  assert.equal((await query()).economics.recognisedRevenueNgnMinor, "40");
  assert.equal((await readOperatingCostReport(db, { ...params, capability: "job_discovery" })).economics.recognisedRevenueNgnMinor, null);
  assert.equal(zero.economics.marginPercent, null);
  assert.equal(zero.economics.contributionNgnMinor, "-300.000000000000000000");
  const alone = await readOperatingCostReport(db, { ...params, ...foreign });
  assert.equal(alone.totals.eventCount, 0);
  assert.equal(alone.economics.completions, 0);
  assert.equal(alone.economics.costPerSuccessfulOutcomeNgnMinor, null);
  assert.equal(alone.economics.p95SuccessfulOutcomeNgnMinor, null);
  await assert.rejects(readOperatingCostReport(db, { ...params, actorUserId: foreign.actorUserId }), { code: "forbidden" });
  const today = await readOperatingCostReport(db, { ...owner, period: "today", asOf });
  assert.equal(today.from, "2040-01-01T00:00:00.000Z");
  const month = await readOperatingCostReport(db, { ...owner, period: "month", asOf: new Date("2040-05-15T02:00:00Z") });
  assert.equal(month.from, "2040-05-01T00:00:00.000Z");
});

test("H3 a corrected shared event restates recipient amounts on the same basis", async () => {
  const owner = await workspace("+2348030517020");
  const other = await workspace("+2348030517021");
  const event = await recordCost(db, { environment: "test", product: "discovery", operation: "read", market: "NG", category: "call",
    unit: "request", provider: "report-shared", sourceOperationId: "shared", attemptId: "one", capability: "discovery", occurredAt: date,
    quantity: "1", evidence: "actual", outcome: "success", disposition: "overhead", observed: { currency: "NGN", amountMinor: "1" } });
  await allocateCost(db, { environment: "test", rootEventId: event.id, expectedVersion: 0, basis: "equal", recipients: [owner, other], unallocatedWeight: 1 });
  await adjustCost(db, { environment: "test", eventId: event.id, reconciliationRef: "shared-correction", currency: "NGN", amountMinor: "2" });
  const report = await readOperatingCostReport(db, { ...owner, period: "custom", from: date, until: next, asOf: new Date("2040-01-01") });
  assert.equal(report.totals.allocatedNgnMinor, "0.666666666666666666");
});

test("M4 reports include durable evidence of a failed observation", async () => {
  const owner = await workspace("+2348030517022");
  await db.transaction((tx) => observeOperatingCost(tx, { ...owner, source: "fixture", capability: "discovery",
    sourceOperationId: "gap-1", occurredAt: date }, async () => { throw new Error("Synthetic observation failure."); }));
  const report = await readOperatingCostReport(db, { ...owner, period: "custom", from: date, until: next, asOf: new Date("2040-01-01") });
  assert.equal(report.meteringGaps, 1);
});

test("M8 customer group references are stable without returning the participant ID", async () => {
  const owner = await workspace("+2348030517023");
  await recordCost(db, { ...owner, participantId: owner.actorUserId, product: "discovery", operation: "read", market: "NG",
    category: "call", unit: "request", provider: "report-opaque", sourceOperationId: "opaque", attemptId: "one", capability: "discovery",
    occurredAt: date, quantity: "1", evidence: "actual", outcome: "success", observed: { currency: "NGN", amountMinor: "1" } });
  const query = () => readOperatingCostReport(db, { ...owner, period: "custom", from: date, until: next, asOf: new Date("2040-01-01") });
  const ref = (await query()).groups.find((row) => row.group === "customer")?.key;
  assert.ok(ref);
  assert.notEqual(ref, owner.actorUserId);
  assert.equal((await query()).groups.find((row) => row.group === "customer")?.key, ref);
});

test("filters and cutoffs apply to the latest revision of a line, never to a superseded one", async () => {
  const owner = await workspace("+2348030517024");
  const input: CostInput = { ...owner, product: "discovery", operation: "read", market: "NG", category: "call", unit: "request",
    provider: "report-latest", sourceOperationId: "latest", attemptId: "one", capability: "first", occurredAt: date, quantity: null,
    evidence: "pending", outcome: "unknown" };
  const pending = await recordCost(db, input);
  // A report cuts off at a JavaScript Date, which holds milliseconds; records hold microseconds. Cut at the first whole
  // millisecond after the pending revision, and record the next revision only once the database clock is past it.
  const cutoff = (await db.queryOne<{ at: Date }>(
    "SELECT date_trunc('milliseconds', recorded_at) + interval '1 millisecond' AS at FROM neo_cost_events WHERE id=$1", [pending.id]))!.at;
  await db.execute("SELECT pg_sleep_until($1::timestamptz + interval '1 millisecond')", [new Date(cutoff).toISOString()]);
  await recordCost(db, { ...input, capability: "second", quantity: "1", evidence: "actual", outcome: "success",
    observed: { currency: "NGN", amountMinor: "7" } });
  const query = (capability: string, asOf = new Date("2040-01-01")) =>
    readOperatingCostReport(db, { ...owner, period: "custom", from: date, until: next, asOf, capability });
  assert.equal((await query("first")).totals.eventCount, 0);
  assert.equal((await query("second")).totals.ngnMinor, "7.000000000000000000");
  assert.equal(pending.state, "pending");
  assert.equal((await query("first", new Date(cutoff))).totals.pending, 1);
});

test("only unresolved gaps leave margin unknown, while the gap count keeps them all", async () => {
  const owner = await workspace("+2348030517025");
  const task = await createNeoTask(db, { ...owner, kind: "workspace" }, {
    purpose: "paid_discovery", requestId: "gap-task", definition: { version: 1, completion: { kind: "verified_fact" } },
  }, date.toISOString());
  const base = { taskId: task.id, expectedAncestorEpochs: [] };
  const started = await settleNeoTask(db, { ...base, requestId: "gap-start", expectedVersion: task.version,
    action: { operation: "start" } }, date.toISOString());
  await db.execute(`INSERT INTO neo_task_evidence (task_id,id,kind,execution_epoch,received_at,provider_occurred_at,ancestor_epochs)
    VALUES ($1,'gap-proof','completion',$2,$3,$3,'[]')`, [task.id, started.epoch, date.toISOString()]);
  await settleNeoTask(db, { ...base, requestId: "gap-complete", expectedVersion: started.version,
    action: { operation: "complete", evidence: { kind: "completion", id: "gap-proof" } } }, date.toISOString());
  await recordCost(db, { ...owner, taskId: task.id, product: "discovery", operation: "read", market: "NG", category: "call",
    unit: "request", provider: "report-gap", sourceOperationId: "gap-cost", attemptId: "one", capability: "discovery",
    occurredAt: date, quantity: "1", evidence: "actual", outcome: "success", observed: { currency: "NGN", amountMinor: "10" } });
  const revenue = { ownerType: "platform", ownerId: "neo", currency: "NGN", accountCode: "neo_service_revenue",
    accountClass: "revenue", normalSide: "credit" } as const;
  await postJournalTransaction(db, { transactionType: "cost_test", sourceType: "neo_task", sourceId: task.id,
    sourceEventId: "gap-revenue", idempotencyKey: "gap-revenue", policyVersion: "test", currency: "NGN",
    description: "Test evidence", occurredAt: date.toISOString(), entries: [
      { account: { ...revenue, accountCode: "psp_clearing", accountClass: "asset", normalSide: "debit" },
        direction: "debit", amount: 40, memo: "Clearing" },
      { account: revenue, direction: "credit", amount: 40, memo: "Service revenue" },
    ] });
  await db.transaction((tx) => observeOperatingCost(tx, { ...owner, source: "fixture", capability: "discovery",
    sourceOperationId: "gap-margin", occurredAt: date }, async () => { throw new Error("Synthetic observation failure."); }));
  const query = (asOf = new Date("2040-01-01")) =>
    readOperatingCostReport(db, { ...owner, period: "custom", from: date, until: next, asOf });
  assert.equal((await query()).economics.contributionNgnMinor, null);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const unresolved = (await db.queryOne<{ at: Date }>("SELECT clock_timestamp() AS at"))!.at;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await resolveMeteringGap(db, { ...owner, source: "fixture", sourceOperationId: "gap-margin", reason: "invoice_applied" });
  const settled = await query();
  assert.equal(settled.economics.contributionNgnMinor, "30.000000000000000000");
  assert.equal(settled.economics.costPerSuccessfulOutcomeNgnMinor, "10.000000000000000000");
  assert.equal(settled.meteringGaps, 1);
  assert.equal((await query(new Date(unresolved))).economics.contributionNgnMinor, null);
});
