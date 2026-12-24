import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { createNeoTask, settleNeoTask } from "../src/neo-core/tasks";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { reserveOperatingCost } from "../src/shared/costs/budgets";
import { readCustomerRevenue } from "../src/shared/costs/customer-economics";
import { recordCost, type CostInput } from "../src/shared/costs/events";
import { readOperatingCostReport } from "../src/shared/costs/reports";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { postJournalTransaction } from "../src/shared/finance/ledger";
import {
  costAdminGate, encodeCsvCell, formatNaira, neoCostAdminResponse, parseCostSelection, resolveWindow, subtractMinor,
} from "../src/entry/neo-cost-admin";

test("costAdminGate allows only internal ops admin roles", () => {
  assert.equal(costAdminGate(undefined), "claim");
  assert.equal(costAdminGate("ops_admin"), "ok");
  assert.equal(costAdminGate("super_admin"), "ok");
  assert.equal(costAdminGate("support_admin"), "forbidden");
  assert.equal(costAdminGate("buyer"), "forbidden");
});

test("parseCostSelection allows from == until and validates custom ranges", () => {
  assert.equal(parseCostSelection(new URLSearchParams("period=bogus")).ok, false);
  assert.equal(parseCostSelection(new URLSearchParams("period=custom")).ok, false);
  assert.equal(parseCostSelection(new URLSearchParams("period=custom&from=not-a-date&until=2026-11-01")).ok, false);
  assert.equal(parseCostSelection(new URLSearchParams("period=custom&from=2026-11-01&until=2026-10-01")).ok, false);
  const sameDay = parseCostSelection(new URLSearchParams("period=custom&from=2026-10-01&until=2026-10-01&workspace=ws-1"));
  assert.equal(sameDay.ok, true);
});

test("encodeCsvCell leaves plain negative numbers unprefixed but still escapes formulas", () => {
  assert.equal(encodeCsvCell("=1+1"), "'=1+1");
  assert.equal(encodeCsvCell("+2348000000001"), "'+2348000000001");
  assert.equal(encodeCsvCell("@cmd"), "'@cmd");
  assert.equal(encodeCsvCell("'already"), "''already");
  assert.equal(encodeCsvCell("-260.000000000000000000"), "-260.000000000000000000");
  assert.equal(encodeCsvCell("-2"), "-2");
  assert.equal(encodeCsvCell("-2+3"), "'-2+3");
  assert.equal(encodeCsvCell("a,b"), '"a,b"');
  assert.equal(encodeCsvCell("  leading"), '"  leading"');
});

test("formatNaira renders a real zero as naira and null as not available", () => {
  assert.equal(formatNaira(null), "not available");
  assert.equal(formatNaira("0"), "₦0.00");
  assert.equal(formatNaira("0.000000000000000000"), "₦0.00");
  assert.equal(formatNaira("350.000000000000000000"), "₦3.50");
  assert.equal(formatNaira("-260.000000000000000000"), "-₦2.60");
});

test("subtractMinor is exact for signed minor amounts", () => {
  assert.equal(subtractMinor("90", "300"), "-210");
  assert.equal(subtractMinor("90.5", "90"), "0.5");
  assert.equal(subtractMinor("0", "0"), "0");
});

test("resolveWindow uses Africa/Lagos day boundaries and an inclusive custom end", () => {
  const now = new Date("2026-12-24T00:00:00Z");
  const today = resolveWindow({ period: "today", workspaceId: "w" }, new Date("2026-10-01T00:30:00Z"));
  assert.equal(today.from.toISOString(), "2026-09-30T23:00:00.000Z"); // Lagos midnight, one hour before UTC midnight
  assert.equal(today.until.toISOString(), "2026-10-01T00:30:00.000Z");
  const month = resolveWindow({ period: "month", workspaceId: "w" }, new Date("2026-10-01T00:30:00Z"));
  assert.equal(month.from.toISOString(), "2026-09-30T23:00:00.000Z"); // 1 Oct in Lagos
  const custom = resolveWindow({ period: "custom", workspaceId: "w", from: new Date("2026-10-01"), until: new Date("2026-10-01") }, now);
  assert.equal(custom.from.toISOString(), "2026-10-01T00:00:00.000Z");
  assert.equal(custom.until.toISOString(), "2026-10-02T00:00:00.000Z"); // inclusive end becomes exclusive next day
});

const db = openTestDatabase();
before(() => runMigrations(db));
after(() => db.close());
const date = new Date("2026-10-01T02:03:00Z");
const until = new Date("2026-11-01T00:00:00Z");
const asOf = new Date("2040-01-01T05:00:00Z");

let fixtureCounter = 0;

async function baseFixture() {
  const n = (++fixtureCounter).toString().padStart(4, "0");
  const ph = (suffix: string) => `+234803${n}${suffix}`;
  const admin = await createUser(db, { phoneNumber: ph("00"), name: "Dash admin", roles: ["ops_admin"] });
  const ws = await createNeoWorkspace(db, { actorUserId: admin.id, name: "Dash workspace", environment: "test" });
  const customerA = await createUser(db, { phoneNumber: ph("01"), name: "Customer A", roles: ["buyer"] });
  const customerB = await createUser(db, { phoneNumber: ph("02"), name: "Customer B", roles: ["buyer"] });
  return { admin, ws, customerA, customerB };
}

const cost = (wsId: string) => (overrides: Partial<CostInput> & {
  participantId: string; provider: string; capability: string; model: string; sourceOperationId: string;
  attemptId: string; quantity: string; evidence: CostInput["evidence"]; outcome: CostInput["outcome"];
}): CostInput => ({
  environment: "test", workspaceId: wsId, product: "discovery", operation: "read", market: "NG", category: "call",
  unit: "request", occurredAt: date, ...overrides,
});

async function completeTask(adminId: string, wsId: string, requestId: string) {
  const task = await createNeoTask(db, { kind: "workspace", actorUserId: adminId, workspaceId: wsId }, {
    purpose: "paid_discovery", requestId, definition: { version: 1, completion: { kind: "verified_fact" } },
  }, date.toISOString());
  const started = await settleNeoTask(db, { taskId: task.id, expectedAncestorEpochs: [], requestId: "start",
    expectedVersion: task.version, action: { operation: "start" } }, date.toISOString());
  const proofId = randomUUID();
  await db.execute(`INSERT INTO neo_task_evidence (task_id,id,kind,execution_epoch,received_at,provider_occurred_at,ancestor_epochs)
    VALUES ($1,$2,'completion',$3,$4,$4,'[]')`, [task.id, proofId, started.epoch, date.toISOString()]);
  await settleNeoTask(db, { taskId: task.id, expectedAncestorEpochs: [], requestId: "complete", expectedVersion: started.version,
    action: { operation: "complete", evidence: { kind: "completion", id: proofId } } }, date.toISOString());
  return task;
}

async function postRevenue(taskId: string, amount: number, idempotencyKey: string) {
  const revenue = { ownerType: "platform", ownerId: "neo", currency: "NGN", accountCode: "neo_service_revenue",
    accountClass: "revenue", normalSide: "credit" } as const;
  const clearing = { ...revenue, accountCode: "psp_clearing", accountClass: "asset", normalSide: "debit" } as const;
  const passThrough = { ...revenue, ownerType: "merchant", ownerId: "dash-merchant", accountCode: "merchant_payable",
    accountClass: "liability" } as const;
  await postJournalTransaction(db, {
    transactionType: "dash_test", sourceType: "neo_task", sourceId: taskId, sourceEventId: idempotencyKey,
    idempotencyKey, policyVersion: "test", currency: "NGN", description: "Dash revenue", occurredAt: date.toISOString(),
    entries: [
      { account: clearing, direction: "debit", amount: amount + 20, memo: "Clearing" },
      { account: revenue, direction: "credit", amount, memo: "Service revenue" },
      { account: passThrough, direction: "credit", amount: 20, memo: "Merchant funds" },
    ],
  });
}

test("missing revenue renders not available plus a completeness warning", async () => {
  const { admin, ws, customerA, customerB } = await baseFixture();
  const taskA = await completeTask(admin.id, ws.id, "dash-task-a");
  const record = cost(ws.id);
  await recordCost(db, record({ participantId: customerA.id, taskId: taskA.id, provider: "openai", capability: "reply_generation",
    model: "gpt-4o-mini", sourceOperationId: "m-1", attemptId: "a", quantity: "1000", evidence: "actual", outcome: "success",
    observed: { currency: "NGN", amountMinor: "100" } }));
  await recordCost(db, record({ participantId: customerA.id, taskId: taskA.id, provider: "openai", capability: "reply_generation",
    model: "gpt-4o", sourceOperationId: "m-2", attemptId: "a", quantity: "2000", evidence: "actual", outcome: "failure", retry: true,
    observed: { currency: "NGN", amountMinor: "200" } }));
  await recordCost(db, record({ participantId: customerB.id, provider: "firecrawl", capability: "job_discovery", model: "firecrawl",
    sourceOperationId: "m-3", attemptId: "a", quantity: "10", evidence: "estimated", outcome: "success",
    observed: { currency: "NGN", amountMinor: "50" } }));
  const response = await neoCostAdminResponse(db, { method: "GET",
    search: new URLSearchParams({ workspace: ws.id, period: "custom", from: "2026-10-01", until: "2026-11-01" }), actorUserId: admin.id });
  assert.equal(response.status, 200);
  const body = String(response.body);
  assert.match(body, /₦3\.50/);
  assert.match(body, /Completeness warning/);
  assert.match(body, /not available/);
  const report = await readOperatingCostReport(db, { actorUserId: admin.id, workspaceId: ws.id, period: "custom", from: date, until, asOf });
  assert.equal(report.economics.recognisedRevenueNgnMinor, null);
  assert.equal(report.totals.ngnMinor, "350.000000000000000000");
});

test("per-customer revenue reconciles once per unique owner and matches report figures", async () => {
  const { admin, ws, customerA, customerB } = await baseFixture();
  const taskA = await completeTask(admin.id, ws.id, "r-task-a");
  const taskB = await completeTask(admin.id, ws.id, "r-task-b");
  const record = cost(ws.id);
  await recordCost(db, record({ participantId: customerA.id, taskId: taskA.id, provider: "openai", capability: "reply_generation",
    model: "gpt-4o-mini", sourceOperationId: "r-1", attemptId: "a", quantity: "1000", evidence: "actual", outcome: "success",
    observed: { currency: "NGN", amountMinor: "300" } }));
  await recordCost(db, record({ participantId: customerB.id, taskId: taskB.id, provider: "firecrawl", capability: "job_discovery",
    model: "firecrawl", sourceOperationId: "r-2", attemptId: "a", quantity: "10", evidence: "actual", outcome: "success",
    observed: { currency: "NGN", amountMinor: "50" } }));
  await postRevenue(taskA.id, 90, "rev-a");
  await postRevenue(taskB.id, 20, "rev-b");
  const report = await readOperatingCostReport(db, { actorUserId: admin.id, workspaceId: ws.id, period: "custom", from: date, until, asOf });
  assert.equal(report.economics.recognisedRevenueNgnMinor, "110");
  assert.equal(report.economics.contributionNgnMinor, "-240.000000000000000000");
  const revenue = await readCustomerRevenue(db, { actorUserId: admin.id, workspaceId: ws.id, period: "custom", from: date, until, asOf });
  assert.equal(revenue.ambiguousTasks, 0);
  assert.equal(revenue.untaggedTaskCosts, 0);
  const customerRefs = report.groups.filter((g) => g.group === "customer");
  assert.equal(customerRefs.length, 2);
  assert.equal(revenue.rows.length, 2); // one revenue row per customer, no duplicates
  const byCost = new Map(customerRefs.map((g) => [g.ngnMinor, g.key]));
  const aRevenue = revenue.rows.find((r) => r.customerRef === byCost.get("300.000000000000000000"));
  const bRevenue = revenue.rows.find((r) => r.customerRef === byCost.get("50.000000000000000000"));
  assert.equal(aRevenue?.revenueNgnMinor, "90");
  assert.equal(bRevenue?.revenueNgnMinor, "20");
  const response = await neoCostAdminResponse(db, { method: "GET",
    search: new URLSearchParams({ workspace: ws.id, period: "custom", from: "2026-10-01", until: "2026-11-01" }), actorUserId: admin.id });
  const body = String(response.body);
  assert.doesNotMatch(body, /Completeness warning/);
  assert.match(body, /₦0\.90/); // customer A revenue 90 kobo
  assert.match(body, /-₦2\.10/); // customer A contribution 90 - 300 kobo
});

test("a shared task and an untagged task force not available", async () => {
  const { admin, ws, customerA, customerB } = await baseFixture();
  const shared = await completeTask(admin.id, ws.id, "s-shared");
  const record = cost(ws.id);
  await recordCost(db, record({ participantId: customerA.id, taskId: shared.id, provider: "openai", capability: "reply_generation",
    model: "gpt-4o-mini", sourceOperationId: "s-1", attemptId: "a", quantity: "100", evidence: "actual", outcome: "success",
    observed: { currency: "NGN", amountMinor: "100" } }));
  await recordCost(db, record({ participantId: customerB.id, taskId: shared.id, provider: "openai", capability: "reply_generation",
    model: "gpt-4o-mini", sourceOperationId: "s-2", attemptId: "a", quantity: "100", evidence: "actual", outcome: "success",
    observed: { currency: "NGN", amountMinor: "100" } }));
  await postRevenue(shared.id, 90, "rev-shared");
  const revenue = await readCustomerRevenue(db, { actorUserId: admin.id, workspaceId: ws.id, period: "custom", from: date, until, asOf });
  assert.equal(revenue.ambiguousTasks, 1);
  assert.equal(revenue.rows.length, 0); // shared revenue is not attributed to either customer
});

test("negative-contribution list includes a customer with cost but no revenue", async () => {
  const { admin, ws, customerA, customerB } = await baseFixture();
  const taskA = await completeTask(admin.id, ws.id, "n-task-a");
  const record = cost(ws.id);
  await recordCost(db, record({ participantId: customerA.id, taskId: taskA.id, provider: "openai", capability: "reply_generation",
    model: "gpt-4o-mini", sourceOperationId: "n-1", attemptId: "a", quantity: "1000", evidence: "actual", outcome: "success",
    observed: { currency: "NGN", amountMinor: "100" } }));
  await recordCost(db, record({ participantId: customerB.id, provider: "firecrawl", capability: "job_discovery", model: "firecrawl",
    sourceOperationId: "n-2", attemptId: "a", quantity: "10", evidence: "actual", outcome: "success",
    observed: { currency: "NGN", amountMinor: "50" } }));
  await postRevenue(taskA.id, 90, "rev-n-a");
  const response = await neoCostAdminResponse(db, { method: "GET",
    search: new URLSearchParams({ workspace: ws.id, period: "custom", from: "2026-10-01", until: "2026-11-01" }), actorUserId: admin.id });
  const body = String(response.body);
  const negativeSection = body.slice(body.indexOf("<h3>Negative-contribution customers</h3>"));
  assert.equal((negativeSection.match(/<li>/g) ?? []).length, 2); // customer A and the cost-only customer B
});

test("CSV carries window and workspace, has no duplicate customer rows, and marks unpriced contribution unavailable", async () => {
  const { admin, ws, customerA } = await baseFixture();
  const taskA = await completeTask(admin.id, ws.id, "c-task-a");
  const record = cost(ws.id);
  await recordCost(db, record({ participantId: customerA.id, taskId: taskA.id, provider: "openai", capability: "reply_generation",
    model: "gpt-4o-mini", sourceOperationId: "c-1", attemptId: "a", quantity: "1000", evidence: "actual", outcome: "success",
    observed: { currency: "NGN", amountMinor: "100" } }));
  const response = await neoCostAdminResponse(db, { method: "GET",
    search: new URLSearchParams({ workspace: ws.id, period: "custom", from: "2026-10-01", until: "2026-11-01", format: "csv" }), actorUserId: admin.id });
  assert.equal(response.status, 200);
  const body = String(response.body);
  assert.match(body, /^section,dimension,key,workspace,from,until,as_of,metering_gaps/);
  assert.match(body, /(^|\n)total,/);
  assert.equal(body.split("\r\n").filter((line) => line.startsWith("customer,")).length, 1); // exactly one customer row
  assert.match(body, /not available/); // contribution unavailable with missing revenue
  assert.doesNotMatch(body, /'-260/); // negative numbers keep their sign
});

test("a member workspace with view_audit appears in the picker", async () => {
  const { admin, ws, customerA } = await baseFixture();
  const owner2 = await createUser(db, { phoneNumber: `+234803${String(++fixtureCounter).padStart(4, "0")}99`, name: "Owner 2", roles: ["merchant_owner"] });
  const ws2 = await createNeoWorkspace(db, { actorUserId: owner2.id, name: "Member workspace", environment: "test" });
  const now = new Date().toISOString();
  const role = await db.queryOne<{ id: string }>("SELECT id FROM neo_workspace_roles WHERE workspace_id=$1 AND key='administrator'", [ws2.id]);
  assert.ok(role);
  const memberId = randomUUID();
  await db.execute(`INSERT INTO neo_workspace_members (id,workspace_id,user_id,role_id,status,invited_by_user_id,joined_at,updated_at)
    VALUES ($1,$2,$3,$4,'active',NULL,$5,$5)`, [memberId, ws2.id, admin.id, role!.id, now]);
  await db.execute(`INSERT INTO neo_workspace_member_scopes (member_id,scope_type,scope_ref) VALUES ($1,'workspace',$2)`, [memberId, ws2.id]);
  const response = await neoCostAdminResponse(db, { method: "GET",
    search: new URLSearchParams({ workspace: ws2.id, period: "month" }), actorUserId: admin.id });
  assert.equal(response.status, 200);
  assert.match(String(response.body), new RegExp(`value="${ws2.id}" selected`));
});

test("seed refuses a production environment or a non-loopback database host", () => {
  const run = (env: Record<string, string>, args: string[]) => spawnSync("node", ["--import", "tsx", "scripts/seed-operating-costs-demo.ts", ...args], {
    env: { ...process.env, ...env }, encoding: "utf8", timeout: 60_000,
  });
  const production = run({ APP_ENV: "production", DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/db" }, ["--validate-only"]);
  assert.notEqual(production.status, 0);
  assert.match(production.stderr, /APP_ENV=production/);
  const remote = run({ APP_ENV: "local" }, ["--validate-only", "--database-url", "postgresql://neo:neo@db.example.com:5432/db"]);
  assert.notEqual(remote.status, 0);
  assert.match(remote.stderr, /non-loopback/);
  const local = run({ APP_ENV: "local", DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/db" }, ["--validate-only"]);
  assert.equal(local.status, 0);
});
