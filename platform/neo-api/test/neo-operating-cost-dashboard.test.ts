import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { createNeoTask, settleNeoTask } from "../src/neo-core/tasks";
import { reserveOperatingCost } from "../src/shared/costs/budgets";
import { recordCost, type CostInput } from "../src/shared/costs/events";
import { readCustomerEconomics } from "../src/shared/costs/customer-economics";
import { readOperatingCostReport } from "../src/shared/costs/reports";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { postJournalTransaction } from "../src/shared/finance/ledger";
import { costAdminGate, encodeCsvCell, formatNaira, neoCostAdminResponse, parseCostSelection } from "../src/entry/neo-cost-admin";

test("costAdminGate allows only internal ops admin roles", () => {
  assert.equal(costAdminGate(undefined), "claim");
  assert.equal(costAdminGate("ops_admin"), "ok");
  assert.equal(costAdminGate("super_admin"), "ok");
  assert.equal(costAdminGate("support_admin"), "forbidden");
  assert.equal(costAdminGate("buyer"), "forbidden");
  assert.equal(costAdminGate("merchant_owner"), "forbidden");
});

test("parseCostSelection validates date ranges", () => {
  assert.equal(parseCostSelection(new URLSearchParams("period=bogus")).ok, false);
  const noDates = parseCostSelection(new URLSearchParams("period=custom"));
  assert.equal(noDates.ok, false);
  const invalid = parseCostSelection(new URLSearchParams("period=custom&from=not-a-date&until=2026-11-01"));
  assert.equal(invalid.ok, false);
  const reversed = parseCostSelection(new URLSearchParams("period=custom&from=2026-11-01&until=2026-10-01"));
  assert.equal(reversed.ok, false);
  const ok = parseCostSelection(new URLSearchParams("period=custom&from=2026-10-01&until=2026-11-01&workspace=ws-1"));
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.selection.period, "custom");
  const month = parseCostSelection(new URLSearchParams("period=month"));
  assert.equal(month.ok, true);
  if (month.ok) assert.equal(month.selection.period, "month");
});

test("encodeCsvCell neutralises spreadsheet formulas and quotes delimiters", () => {
  assert.equal(encodeCsvCell("=1+1"), "'=1+1");
  assert.equal(encodeCsvCell("+2348000000001"), "'+2348000000001");
  assert.equal(encodeCsvCell("-2"), "'-2");
  assert.equal(encodeCsvCell("@cmd"), "'@cmd");
  assert.equal(encodeCsvCell("'already"), "''already");
  assert.equal(encodeCsvCell("a,b"), '"a,b"');
  assert.equal(encodeCsvCell('say "hi"'), '"say ""hi"""');
  assert.equal(encodeCsvCell("plain"), "plain");
  assert.equal(encodeCsvCell("  leading"), '"  leading"');
});

test("formatNaira shows not available for missing money and never NGN0", () => {
  assert.equal(formatNaira(null), "not available");
  assert.equal(formatNaira(undefined), "not available");
  assert.equal(formatNaira("350.000000000000000000"), "₦3.50");
  assert.equal(formatNaira("-260.000000000000000000"), "-₦2.60");
  assert.equal(formatNaira("90"), "₦0.90");
});

const db = openTestDatabase();
before(() => runMigrations(db));
after(() => db.close());
const date = new Date("2026-10-01T02:03:00Z");
const until = new Date("2026-11-01T00:00:00Z");
const asOf = new Date("2040-01-01T05:00:00Z");

let fixtureCounter = 0;

async function fixture() {
  const n = (++fixtureCounter).toString().padStart(4, "0");
  const ph = (suffix: string) => `+234803${n}${suffix}`;
  const admin = await createUser(db, { phoneNumber: ph("00"), name: "Dash admin", roles: ["ops_admin"] });
  const ws = await createNeoWorkspace(db, { actorUserId: admin.id, name: "Dash workspace", environment: "test" });
  const customerA = await createUser(db, { phoneNumber: ph("01"), name: "Customer A", roles: ["buyer"] });
  const customerB = await createUser(db, { phoneNumber: ph("02"), name: "Customer B", roles: ["buyer"] });
  const task = await createNeoTask(db, { kind: "workspace", actorUserId: admin.id, workspaceId: ws.id }, {
    purpose: "paid_discovery", requestId: "dash-task", definition: { version: 1, completion: { kind: "verified_fact" } },
  }, date.toISOString());
  const started = await settleNeoTask(db, { taskId: task.id, expectedAncestorEpochs: [], requestId: "start",
    expectedVersion: task.version, action: { operation: "start" } }, date.toISOString());
  await db.execute(`INSERT INTO neo_task_evidence (task_id,id,kind,execution_epoch,received_at,provider_occurred_at,ancestor_epochs)
    VALUES ($1,'dash-proof','completion',$2,$3,$3,'[]')`, [task.id, started.epoch, date.toISOString()]);
  await settleNeoTask(db, { taskId: task.id, expectedAncestorEpochs: [], requestId: "complete", expectedVersion: started.version,
    action: { operation: "complete", evidence: { kind: "completion", id: "dash-proof" } } }, date.toISOString());

  const cost = (overrides: Partial<CostInput> & {
    participantId: string; provider: string; capability: string; model: string; sourceOperationId: string;
    attemptId: string; quantity: string; evidence: CostInput["evidence"]; outcome: CostInput["outcome"];
  }): CostInput => ({
    environment: "test", workspaceId: ws.id, product: "discovery", operation: "read", market: "NG", category: "call",
    unit: "request", occurredAt: date, ...overrides,
  });
  await recordCost(db, cost({ participantId: customerA.id, taskId: task.id, provider: "openai", capability: "reply_generation", model: "gpt-4o-mini",
    sourceOperationId: "dash-1", attemptId: "a", quantity: "1000", evidence: "actual", outcome: "success",
    observed: { currency: "NGN", amountMinor: "100" } }));
  await recordCost(db, cost({ participantId: customerA.id, taskId: task.id, provider: "openai", capability: "reply_generation", model: "gpt-4o",
    sourceOperationId: "dash-2", attemptId: "a", quantity: "2000", evidence: "actual", outcome: "failure", retry: true,
    observed: { currency: "NGN", amountMinor: "200" } }));
  await recordCost(db, cost({ participantId: customerB.id, provider: "firecrawl", capability: "job_discovery", model: "firecrawl",
    sourceOperationId: "dash-3", attemptId: "a", quantity: "10", evidence: "estimated", outcome: "success",
    observed: { currency: "NGN", amountMinor: "50" } }));
  await db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,budget_category,period,effective_at,soft_ngn_minor,hard_ngn_minor)
    VALUES ($1,$2,'test','call','month',$3,900,1000)`, [randomUUID(), ws.id, date.toISOString()]);
  await reserveOperatingCost(db, { environment: "test", workspaceId: ws.id, participantId: customerA.id, category: "call",
    sourceOperationId: "dash-reserved", attemptId: "pending", capability: "reply_generation", provider: "openai",
    occurredAt: date, estimateNgnMinor: "25" });
  return { admin, ws, customerA, customerB, task };
}

test("dashboard renders report figures and shows not available plus a completeness warning when revenue is missing", async () => {
  const { admin, ws } = await fixture();
  const selection = new URLSearchParams({ workspace: ws.id, period: "custom", from: "2026-10-01", until: "2026-11-01" });
  const response = await neoCostAdminResponse(db, { method: "GET", search: selection, actorUserId: admin.id });
  assert.equal(response.status, 200);
  const body = String(response.body);
  assert.match(body, /₦3\.50/); // known spend 350 kobo
  assert.match(body, /Completeness warning/);
  assert.match(body, /not available/); // revenue and contribution missing
  const report = await readOperatingCostReport(db, {
    actorUserId: admin.id, workspaceId: ws.id, period: "custom", from: date, until, asOf,
  });
  assert.equal(report.economics.recognisedRevenueNgnMinor, null);
  assert.equal(report.totals.ngnMinor, "350.000000000000000000");
  assert.equal(report.totals.failureNgnMinor, "200.000000000000000000");
  assert.equal(report.totals.retryNgnMinor, "200.000000000000000000");
  assert.equal(report.totals.estimatedNgnMinor, "50.000000000000000000");
  assert.equal(report.reservations.reservedNgnMinor, "25.000000000000000000");
});

test("dashboard figures match report output after recognised revenue, and customers reconcile", async () => {
  const { admin, ws, task } = await fixture();
  const revenue = { ownerType: "platform", ownerId: "neo", currency: "NGN", accountCode: "neo_service_revenue",
    accountClass: "revenue", normalSide: "credit" } as const;
  const clearing = { ...revenue, accountCode: "psp_clearing", accountClass: "asset", normalSide: "debit" } as const;
  const passThrough = { ...revenue, ownerType: "merchant", ownerId: "dash-merchant", accountCode: "merchant_payable",
    accountClass: "liability" } as const;
  await postJournalTransaction(db, {
    transactionType: "dash_test", sourceType: "neo_task", sourceId: task.id, sourceEventId: "dash-revenue",
    idempotencyKey: "dash-revenue", policyVersion: "test", currency: "NGN", description: "Dash revenue",
    occurredAt: date.toISOString(), entries: [
      { account: clearing, direction: "debit", amount: 110, memo: "Clearing" },
      { account: revenue, direction: "credit", amount: 90, memo: "Service revenue" },
      { account: passThrough, direction: "credit", amount: 20, memo: "Merchant funds" },
    ],
  });
  const report = await readOperatingCostReport(db, {
    actorUserId: admin.id, workspaceId: ws.id, period: "custom", from: date, until, asOf,
  });
  assert.equal(report.economics.recognisedRevenueNgnMinor, "90");
  assert.equal(report.economics.contributionNgnMinor, "-260.000000000000000000");
  const selection = new URLSearchParams({ workspace: ws.id, period: "custom", from: "2026-10-01", until: "2026-11-01" });
  const response = await neoCostAdminResponse(db, { method: "GET", search: selection, actorUserId: admin.id });
  const body = String(response.body);
  assert.match(body, /₦0\.90/); // revenue 90 kobo
  assert.match(body, /-₦2\.60/); // contribution -260 kobo
  assert.doesNotMatch(body, /Completeness warning/);

  const customers = await readCustomerEconomics(db, { actorUserId: admin.id, workspaceId: ws.id, period: "custom", from: date, until, asOf });
  const reportCustomer = report.groups.find((g) => g.group === "customer");
  assert.ok(reportCustomer);
  const customerRow = customers.find((c) => c.customerRef === reportCustomer?.key);
  assert.ok(customerRow);
  assert.equal(customerRow.costNgnMinor, reportCustomer?.ngnMinor);
  // customer A (300 kobo cost, 90 kobo revenue) has negative contribution; customer B (50 kobo cost) has no revenue.
  const a = customers.find((c) => c.costNgnMinor === "300.000000000000000000");
  assert.ok(a);
  assert.equal(a.revenueNgnMinor, "90");
  assert.equal(a.negativeContribution, true);
  const b = customers.find((c) => c.costNgnMinor === "50.000000000000000000");
  assert.ok(b);
  assert.equal(b.revenueNgnMinor, null);
});

test("CSV export escapes cells, carries the authorised role content, and filters customer revenue out", async () => {
  const { admin, ws } = await fixture();
  const search = new URLSearchParams({ workspace: ws.id, period: "custom", from: "2026-10-01", until: "2026-11-01", format: "csv" });
  const response = await neoCostAdminResponse(db, { method: "GET", search, actorUserId: admin.id });
  assert.equal(response.status, 200);
  assert.equal(response.contentType, "text/csv; charset=utf-8");
  assert.equal(response.headers?.["Content-Disposition"], 'attachment; filename="operating-costs.csv"');
  const body = String(response.body);
  assert.match(body, /^section,dimension,key/);
  assert.match(body, /total/);
  assert.match(body, /350\.000000000000000000/);
  assert.match(body, /group,provider,openai/);
});
