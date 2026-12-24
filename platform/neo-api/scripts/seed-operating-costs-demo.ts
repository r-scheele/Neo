import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { createUser, findUserByPhoneNumber } from "../src/commerce/commerce";
import { createNeoWorkspace, listNeoWorkspacesForActor } from "../src/neo-core/workspaces";
import { createNeoTask, settleNeoTask } from "../src/neo-core/tasks";
import { allocateCost } from "../src/shared/costs/allocation";
import { reserveOperatingCost } from "../src/shared/costs/budgets";
import { recordCost, type CostInput } from "../src/shared/costs/events";
import { openDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { postJournalTransaction } from "../src/shared/finance/ledger";

type Options = { databaseUrl: string; adminPhone: string; validateOnly: boolean };

function readOptions(argv: string[]): Options {
  let databaseUrl = process.env.DATABASE_URL?.trim() || "postgresql://neo:neo@127.0.0.1:5432/neo_homes_mobile_dev";
  let adminPhone = "+2348000000001";
  let validateOnly = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--database-url" && argv[index + 1]) { databaseUrl = argv[++index]!; }
    else if (argument === "--admin-phone" && argv[index + 1]) { adminPhone = argv[++index]!; }
    else if (argument === "--validate-only") { validateOnly = true; }
    else if (argument === "--help") {
      console.log("Usage: node --import tsx scripts/seed-operating-costs-demo.ts [--admin-phone +234...] [--database-url URL] [--validate-only]");
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${argument}`);
      process.exit(2);
    }
  }
  return { databaseUrl, adminPhone, validateOnly };
}

// The demo creates an ops_admin user and writes synthetic money evidence, so it
// refuses to run anywhere except a local environment against a loopback database.
function assertSafeTarget(options: Options): void {
  if (process.env.APP_ENV !== "local") {
    throw new Error(`seed-operating-costs-demo refuses to run with APP_ENV=${process.env.APP_ENV ?? "(unset)"}; run with APP_ENV=local.`);
  }
  let url: URL;
  let host: string;
  try {
    url = new URL(options.databaseUrl);
    // Ask pg, not the URL: a ?host= parameter or PGHOST changes where it connects.
    host = new Client({ connectionString: options.databaseUrl }).host;
  } catch {
    throw new Error("seed-operating-costs-demo requires a valid postgres DATABASE_URL.");
  }
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) {
    throw new Error(`seed-operating-costs-demo refuses to run against a non-loopback database host (${host}).`);
  }
  // pg keeps the URL brackets on an IPv6 host and cannot resolve them.
  if (host === "[::1]") {
    url.searchParams.set("host", "::1");
    options.databaseUrl = url.toString();
  }
}

const options = readOptions(process.argv.slice(2));
assertSafeTarget(options);

if (options.validateOnly) {
  console.log(JSON.stringify({
    databaseUrl: options.databaseUrl, adminPhone: options.adminPhone,
    seeds: ["admin user", "workspace", "customers", "cost events", "shared allocation", "reservation", "budget limit", "completed task", "journal revenue"],
    after: "start the dev server and open /admin/operating-costs?workspace=<id> after admin step-up",
  }, null, 2));
  process.exit(0);
}

const db = openDatabase(options.databaseUrl);
await runMigrations(db);

try {
  const admin = await findUserByPhoneNumber(db, options.adminPhone)
    ?? await createUser(db, { phoneNumber: options.adminPhone, name: "Cost dashboard admin", roles: ["ops_admin"] });
  const existing = (await listNeoWorkspacesForActor(db, { actorUserId: admin.id }))
    .find((workspace) => workspace.slug === "operating-costs-demo");
  const workspaceId = existing?.id ?? (await createNeoWorkspace(db, {
    actorUserId: admin.id, name: "Operating costs demo", slug: "operating-costs-demo", environment: "local",
  })).id;
  if (existing && await db.queryOne("SELECT 1 FROM neo_cost_events WHERE workspace_id = $1 LIMIT 1", [workspaceId])) {
    console.log(`Workspace ${workspaceId} already has cost events; skipped reseeding.`);
  } else {
    await seed(db, admin.id, workspaceId);
    console.log(`Seeded operating cost demo data for workspace ${workspaceId}.`);
  }
  console.log(`Open http://127.0.0.1:9090/admin/operating-costs?workspace=${workspaceId} after stepping up as admin (${options.adminPhone}).`);
} finally {
  await db.close();
}

async function seed(db: AppDatabase, adminUserId: string, workspaceId: string): Promise<void> {
  const environment = "local" as const;
  const customers = await Promise.all(["+2348000000011", "+2348000000012", "+2348000000013", "+2348000000014"]
    .map(async (phone, index) => createUser(db, { phoneNumber: phone, name: `Demo customer ${index + 1}`, roles: ["buyer"] })));
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000);

  const cost = (overrides: Partial<CostInput> & {
    participantId: string; provider: string; capability: string; model: string;
    sourceOperationId: string; attemptId: string; quantity: string; evidence: CostInput["evidence"];
    outcome: CostInput["outcome"]; occurredAt: Date;
  }): CostInput => ({
    environment, workspaceId, product: "discovery", operation: "read", market: "NG", category: "call", unit: "request",
    ...overrides,
  });

  await recordCost(db, cost({ participantId: customers[0]!.id, provider: "openai", capability: "reply_generation", model: "gpt-4o-mini",
    sourceOperationId: "demo-1", attemptId: "a", quantity: "1000", evidence: "actual", outcome: "success", occurredAt: at(15),
    observed: { currency: "NGN", amountMinor: "150" } }));
  await recordCost(db, cost({ participantId: customers[0]!.id, provider: "openai", capability: "reply_generation", model: "gpt-4o-mini",
    sourceOperationId: "demo-2", attemptId: "a", quantity: "400", evidence: "actual", outcome: "failure", occurredAt: at(30),
    observed: { currency: "NGN", amountMinor: "60" } }));
  await recordCost(db, cost({ participantId: customers[1]!.id, provider: "openai", capability: "reply_generation", model: "gpt-4o",
    sourceOperationId: "demo-3", attemptId: "a", quantity: "3000", evidence: "actual", outcome: "success", occurredAt: at(60),
    observed: { currency: "NGN", amountMinor: "900" } }));
  await recordCost(db, cost({ participantId: customers[1]!.id, provider: "openai", capability: "reply_generation", model: "gpt-4o",
    sourceOperationId: "demo-3", attemptId: "b", quantity: "3000", evidence: "actual", outcome: "success", retry: true, occurredAt: at(61),
    observed: { currency: "NGN", amountMinor: "900" } }));
  await recordCost(db, cost({ participantId: customers[2]!.id, provider: "firecrawl", capability: "job_discovery", model: "firecrawl",
    sourceOperationId: "demo-4", attemptId: "a", quantity: "5", evidence: "actual", outcome: "success", occurredAt: at(120),
    observed: { currency: "NGN", amountMinor: "25" } }));
  await recordCost(db, cost({ participantId: customers[2]!.id, provider: "firecrawl", capability: "job_discovery", model: "firecrawl",
    sourceOperationId: "demo-5", attemptId: "a", quantity: "2", evidence: "estimated", outcome: "success", occurredAt: at(150),
    observed: { currency: "NGN", amountMinor: "10" } }));
  await recordCost(db, cost({ participantId: customers[3]!.id, provider: "meta-whatsapp", capability: "notifications", model: "meta-whatsapp",
    sourceOperationId: "demo-6", attemptId: "a", quantity: "8", evidence: "actual", outcome: "success", occurredAt: at(180),
    observed: { currency: "NGN", amountMinor: "40" } }));

  const overhead = await recordCost(db, { environment, product: "discovery", operation: "read", market: "NG", category: "shared",
    unit: "request", provider: "openai", capability: "reply_generation", model: "gpt-4o-mini", disposition: "overhead",
    sourceOperationId: "demo-shared", attemptId: "a", quantity: "5000", evidence: "actual", outcome: "success",
    occurredAt: at(90), observed: { currency: "NGN", amountMinor: "750" } });
  await allocateCost(db, { environment, rootEventId: overhead.id, expectedVersion: 0, basis: "equal",
    recipients: [{ workspaceId }], unallocatedWeight: 1 });

  await db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,budget_category,period,effective_at,soft_ngn_minor,hard_ngn_minor)
    VALUES ($1,$2,$3,'call','month',$4,2500,3000)`, [randomUUID(), workspaceId, environment, at(30).toISOString()]);
  await reserveOperatingCost(db, { environment, workspaceId, participantId: customers[2]!.id, category: "call",
    sourceOperationId: "demo-reserved", attemptId: "pending", capability: "job_discovery", provider: "firecrawl",
    occurredAt: at(10), estimateNgnMinor: "18" });

  const task = await createNeoTask(db, { kind: "workspace", actorUserId: adminUserId, workspaceId }, {
    purpose: "paid_discovery", requestId: "seed-cost-task", definition: { version: 1, completion: { kind: "verified_fact" } },
  }, at(40).toISOString());
  const started = await settleNeoTask(db, { taskId: task.id, expectedAncestorEpochs: [], requestId: "start",
    expectedVersion: task.version, action: { operation: "start" } }, at(40).toISOString());
  await db.execute(`INSERT INTO neo_task_evidence (task_id,id,kind,execution_epoch,received_at,provider_occurred_at,ancestor_epochs)
    VALUES ($1,'seed-completion','completion',$2,$3,$3,'[]')`, [task.id, started.epoch, at(35).toISOString()]);
  await settleNeoTask(db, { taskId: task.id, expectedAncestorEpochs: [], requestId: "complete", expectedVersion: started.version,
    action: { operation: "complete", evidence: { kind: "completion", id: "seed-completion" } } }, at(30).toISOString());
  await recordCost(db, cost({ participantId: customers[0]!.id, taskId: task.id, provider: "openai", capability: "job_discovery",
    model: "gpt-4o-mini", sourceOperationId: "seed-task-cost", attemptId: "a", quantity: "1", evidence: "actual", outcome: "success",
    occurredAt: at(35), observed: { currency: "NGN", amountMinor: "100" } }));

  const revenue = { ownerType: "platform", ownerId: "neo", currency: "NGN", accountCode: "neo_service_revenue",
    accountClass: "revenue", normalSide: "credit" } as const;
  const clearing = { ...revenue, accountCode: "psp_clearing", accountClass: "asset", normalSide: "debit" } as const;
  const passThrough = { ...revenue, ownerType: "merchant", ownerId: "seed-merchant", accountCode: "merchant_payable",
    accountClass: "liability" } as const;
  await postJournalTransaction(db, {
    transactionType: "seed_demo", sourceType: "neo_task", sourceId: task.id, sourceEventId: "seed-revenue",
    idempotencyKey: "seed-cost-demo-revenue", policyVersion: "test", currency: "NGN", description: "Seeded demo revenue",
    occurredAt: at(20).toISOString(), entries: [
      { account: clearing, direction: "debit", amount: 110, memo: "Clearing" },
      { account: revenue, direction: "credit", amount: 90, memo: "Service revenue" },
      { account: passThrough, direction: "credit", amount: 20, memo: "Merchant funds" },
    ],
  });
}
