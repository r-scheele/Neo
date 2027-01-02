import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test, { after, before, type TestContext } from "node:test";
import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { webResponseForRequest } from "../src/entry/web";
import { createHomesMobileSession, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { NEO_TRAINING_ACADEMY_EXAMPLE, NEO_FOOTBALL_COMPETITION_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { acceptNeoWorkspaceInvitation, createNeoWorkspaceInvitation, revokeNeoWorkspaceMember } from "../src/neo-core/membership";
import { createNeoInsightSelectorFromEnv, readNeoProgrammeInsights, type NeoInsightSelector } from "../src/neo-core/programme-insights";
import { changeProfileMemory, PROFILE_MEMORY_FORM_MS, PROFILE_MEMORY_PURPOSE } from "../src/neo-core/profile-memory";
import { exportNeoProgrammePaymentSummary } from "../src/neo-core/programme-payment-intents";
import type { NeoReportActor } from "../src/neo-core/programme-reporting";
import { createProgrammeInstance } from "../src/neo-core/programme-runtime";
import { createNeoWorkspaceBilling } from "../src/neo-core/workspace-billing";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { createObservability } from "../src/shared/observability";
import { confirmTestBillingChange } from "./helpers/neo-billing";
import { verifiedHomesParticipant } from "./canonical-participant-fixture";

const JAN = "2026-01-01T00:00:00.000Z";
const FEB = "2026-02-01T00:00:00.000Z";
const NOW = "2026-03-10T00:00:00.000Z";
const STALE = "2026-03-03T00:00:00.000Z";
const RECENT = "2026-03-03T00:00:00.001Z";
const DEADLINE = "2026-03-17T00:00:00.000Z";
const SECRET = "sensitive@example.test";
const KEY = "a".repeat(64);
const modelBudget = {
  version: "neo-model-budget-v1", softPercent: 100,
  turn: { tokens: 10_000, costNanos: 10_000 }, goal: { tokens: 100_000, costNanos: 100_000 },
  primary: { model: "test-insight-model", maximumInputTokens: 5_000, maximumOutputTokens: 128,
    inputNanosPerToken: 1, outputNanosPerToken: 1 },
};
const providerUsage = { input_tokens: 30, output_tokens: 12, total_tokens: 42 };
const env = {
  APP_ENV: "test" as const, APP_URL: "http://127.0.0.1:9365", AUTH_SESSION_SECRET: "insight-fixture-secret-only-for-tests",
  RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
  NEO_MODEL_BUDGET: JSON.stringify(modelBudget),
};
let db: AppDatabase;
before(async () => { db = openTestDatabase(); await runMigrations(db); });
after(async () => { await db?.close(); });

async function owner(phone: string) {
  const user = await createUser(db, { phoneNumber: phone, name: "Programme owner", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Programme office", environment: "test", now: JAN });
  return { actorUserId: user.id, workspaceId: workspace.id };
}

async function activateAiPlan(actor: NeoReportActor, aiUnits = 100_000) {
  const planVersionId = `test-${randomUUID()}`;
  await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits)
    VALUES ($1,$1,1,'Test AI plan',$2)`, [planVersionId, JSON.stringify({ ai_units: aiUnits })]);
  const now = Date.now();
  await confirmTestBillingChange(createNeoWorkspaceBilling(db), {
    ...actor, operationId: "activate", transition: { kind: "activate", planVersionId, period: {
      startsAt: new Date(now - 86_400_000).toISOString(), endsAt: new Date(now + 86_400_000).toISOString(),
    } },
  });
}

function modelUsage(actor: NeoReportActor) {
  return db.query<{ source: string; delta: number }>(`SELECT source, delta FROM neo_billing_usage_events
    WHERE workspace_id = $1 AND metric = 'ai_units' ORDER BY source`, [actor.workspaceId]);
}

async function programme(actor: NeoReportActor, key: string, name: string, academy = false) {
  const definition = academy ? NEO_TRAINING_ACADEMY_EXAMPLE : NEO_FOOTBALL_COMPETITION_EXAMPLE;
  const draft = await createNeoApplicationDraft(db, { ...actor, key, name, definition, now: JAN });
  const preview = await previewNeoApplicationDefinition(db, { ...actor, definitionId: draft.id });
  const published = await publishNeoApplicationDefinition(db, { ...actor, definitionId: draft.id, expectedDigest: preview.digestSha256, now: JAN });
  return await createProgrammeInstance(db, { ...actor, definitionId: draft.id, versionId: published.version.id, key, name, now: JAN });
}

async function application(actor: NeoReportActor, instanceId: string, status: string, at: string, key?: string, form = "team_registration") {
  const id = randomUUID();
  await db.execute(`INSERT INTO neo_programme_submissions
    (id, workspace_id, instance_id, kind, record_key, answers_json, status, submitted_at, decided_at, created_by_user_id, created_at, updated_at)
    VALUES ($1,$2,$3,'application','team',$4,$5,$6,$7,$8,$9,$9)`,
  [id, actor.workspaceId, instanceId, JSON.stringify({ email: SECRET }), status,
    status === "draft" ? null : at, status === "approved" ? at : null, actor.actorUserId, at]);
  if (key) await db.execute(`INSERT INTO neo_form_drafts (workspace_id, instance_id, submission_id, form_key, ready_to_submit, duplicate_key)
    VALUES ($1,$2,$3,$4,TRUE,$5)`, [actor.workspaceId, instanceId, id, form, key]);
  return id;
}

async function addRecord(actor: NeoReportActor, programmeId: string, at: string, archived = false) {
  await db.execute(`INSERT INTO neo_records (id, workspace_id, instance_id, record_type, data_json, created_by_user_id, updated_by_user_id, created_at, updated_at, archived_at)
    VALUES ($1,$2,$3,'team',$4,$5,$5,$6,$6,$7)`, [randomUUID(), actor.workspaceId, programmeId, JSON.stringify({ email: SECRET }),
    actor.actorUserId, at, archived ? NOW : null]);
}

async function event(scope: string[], amount: number, status: "verified" | "refunded", at: string) {
  const id = randomUUID();
  await db.execute(`INSERT INTO neo_programme_payment_events
    (id, workspace_id, instance_id, submission_id, provider_event_key, status, amount_minor_units, currency, occurred_at, recorded_at)
    VALUES ($1,$2,$3,$4,$1,$5,$6,'NGN',$7,$7)`, [id, ...scope, status, amount, at]);
  return id;
}

async function capture(scope: string[], amount: number, at: string, allocate = true, instalment?: string) {
  const id = randomUUID();
  await db.execute(`INSERT INTO neo_programme_payment_intents
    (id, workspace_id, instance_id, submission_id, rule_key, instalment_key, operation_key, provider, provider_reference, amount_minor_units, currency, status, expires_at, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$1,'synthetic',$1,$7,'NGN','confirmed',$8,$9)`,
  [id, ...scope, instalment ? "tuition" : "team_fee", instalment ?? null, amount, DEADLINE, JAN]);
  const entry = allocate ? await event(scope, amount, "verified", at) : null;
  await db.execute(`INSERT INTO neo_programme_payment_receipts
    (intent_id, workspace_id, instance_id, submission_id, provider, provider_event_id, provider_transaction_id, amount_minor_units, currency,
      disposition, allocated_event_id, confirmed_at, recorded_at)
    VALUES ($1,$2,$3,$4,'synthetic',$1,$1,$5,'NGN',$6,$7,$8,$8)`,
  [id, ...scope, amount, allocate ? "allocated" : "reconcile_amount", entry, at]);
  return id;
}

async function refund(scope: string[], intent: string, amount: number) {
  const id = randomUUID();
  await db.execute(`INSERT INTO neo_programme_payment_refunds
    (intent_id, workspace_id, instance_id, submission_id, provider, provider_case_reference, provider_transaction_id, matched_transaction,
     amount_minor_units, currency, recorded_at) VALUES ($1,$2,$3,$4,'synthetic',$5,$1,TRUE,$6,'NGN',$7)`, [intent, ...scope, id, amount, FEB]);
  const entry = await event(scope, amount, "refunded", FEB);
  await db.execute(`INSERT INTO neo_programme_payment_refund_allocations
    (workspace_id, instance_id, submission_id, provider, provider_case_reference, allocation_event_id)
     VALUES ($1,$2,$3,'synthetic',$4,$5)`, [...scope, id, entry]);
}

function request(instanceIds: string[], metrics = ["revenue", "completion", "records"]) {
  return { selection: { instanceIds, metrics }, fromMonth: "2026-01", throughMonth: "2026-03" };
}

test("insights pass only relevant, current programme memory to the mock selector", async () => {
  const actor = await owner("+2348010177011");
  const league = await programme(actor, "memory-league", "Community League");
  await application(actor, league.id, "draft", STALE);
  await application(actor, league.id, "changes_requested", FEB);
  const input = request([league.id], ["completion"]);
  const purpose = PROFILE_MEMORY_PURPOSE;
  const grant = { purpose, category: "preference", action: "grant", event: randomUUID(), revision: null,
    eventExpiresAt: Date.now() + PROFILE_MEMORY_FORM_MS };
  const save = { ...grant, action: "save", event: randomUUID(), revision: grant.event, value: "brief" };
  const profile = { ...grant, category: "profile", event: randomUUID() };
  await changeProfileMemory(db, actor, profile);
  await changeProfileMemory(db, actor, { ...profile, action: "save", event: randomUUID(), revision: profile.event, value: "finance" });
  await changeProfileMemory(db, actor, grant);
  await changeProfileMemory(db, actor, save);
  const result = await readNeoProgrammeInsights(db, actor, { ...input, summaryLength: "standard" }, {
    now: NOW,
    selectHighlights: async (facts, _signal, memory) => {
      assert.deepEqual(memory, { summaryLength: "standard" });
      assert.doesNotMatch(JSON.stringify({ facts, memory }), /finance|@example|source_event|consent/);
      return [facts[1]!.id];
    },
  });
  assert.equal(result.explanation.method, "ai_selected");
  let seen: unknown;
  const afterWithdrawal = await readNeoProgrammeInsights(db, actor, input, {
    now: NOW,
    selectHighlights: async (facts, _signal, memory) => {
      seen = memory;
      await changeProfileMemory(db, actor, { ...grant, action: "withdraw", event: randomUUID(), revision: save.event });
      return [facts[1]!.id];
    },
  });
  assert.deepEqual(seen, { summaryLength: "brief" });
  assert.equal(afterWithdrawal.explanation.method, "recorded_facts");
  assert.deepEqual(afterWithdrawal.explanation.highlights, afterWithdrawal.facts.map(({ id }) => id));
});

test("cached insight selections are keyed by current memory and respect the brief limit", async () => {
  const actor = await owner("+2348010177012");
  const league = await programme(actor, "memory-cache-league", "Cache League");
  await application(actor, league.id, "draft", STALE);
  await application(actor, league.id, "changes_requested", FEB);
  const input = request([league.id], ["completion"]);
  const seen: unknown[] = [];
  const selectHighlights: NeoInsightSelector = async (facts, _signal, memory) => { seen.push(memory); return [facts[0]!.id]; };
  for (const summaryLength of ["standard", "standard", "brief"] as const) {
    const result = await readNeoProgrammeInsights(db, actor, { ...input, summaryLength }, { now: NOW, selectHighlights });
    assert.equal(result.explanation.method, "ai_selected");
  }
  // The repeated standard request reuses the cached selection; the brief request is a new selection.
  assert.deepEqual(seen, [{ summaryLength: "standard" }, { summaryLength: "brief" }]);

  const mock = createNeoInsightSelectorFromEnv({ ...env, MOCK_AI_PROVIDER: true } as RuntimeEnv);
  assert.ok(mock);
  await activateAiPlan(actor);
  const facts = ["F1", "F2", "F3", "F4", "F5"].map((id) => ({ id, kind: "stale_drafts", confidence: "recorded" as const, sourceCount: 1 }));
  const context = { db, actor, goalRef: "test-summary-length" };
  assert.equal((await mock(facts, new AbortController().signal, { summaryLength: "brief" }, context) as string[]).length, 3);
  assert.equal((await mock(facts, new AbortController().signal, { summaryLength: "standard" }, context) as string[]).length, 5);
});

test("provider insight selection orders by memory, sends only the limit and keeps withdrawal current", async (t) => {
  const actor = await owner("+2348010177013");
  await activateAiPlan(actor);
  const league = await programme(actor, "memory-provider-league", "Provider League");
  for (let index = 0; index < 3; index++) await application(actor, league.id, "draft", STALE);
  const approved = await application(actor, league.id, "approved", FEB);
  await application(actor, league.id, "approved", JAN);
  await capture([actor.workspaceId, league.id, approved], 700, FEB, false);
  const remember = async (category: string, value: string) => {
    const grant = { purpose: PROFILE_MEMORY_PURPOSE, category, action: "grant", event: randomUUID(), revision: null,
      eventExpiresAt: Date.now() + PROFILE_MEMORY_FORM_MS };
    await changeProfileMemory(db, actor, grant);
    const save = { ...grant, action: "save", event: randomUUID(), revision: grant.event, value };
    await changeProfileMemory(db, actor, save);
    return () => changeProfileMemory(db, actor, { ...grant, action: "withdraw", event: randomUUID(), revision: save.event });
  };
  const withdrawFocus = await remember("profile", "finance");
  await remember("preference", "brief");
  await remember("stable_fact", "monthly");
  const input = request([league.id], ["completion", "revenue"]);

  let reply: unknown = { highlightIds: ["F2"] };
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return Response.json({ output_text: JSON.stringify(reply), usage: providerUsage });
  });
  const providerEnv = {
    ...env, PROCESS_ROLE: "web", MOCK_AI_PROVIDER: false, OPENAI_API_KEY: "mock-insights-key",
    AI_DRAFT_BASE_URL: "https://planner.example.test", AI_DRAFT_MODEL: "test-insight-model",
  } as RuntimeEnv;
  const selected = await readNeoProgrammeInsights(db, actor, input, { now: NOW, selectHighlights: createNeoInsightSelectorFromEnv(providerEnv) });
  assert.deepEqual(selected.facts.map(({ id, kind }) => [id, kind]), [
    ["F1", "stale_drafts"], ["F2", "payment_evidence_gaps"], ["F3", "balance_coverage"], ["F4", "outstanding_balance"], ["F5", "monthly_comparison"],
  ]);
  assert.deepEqual(selected.explanation, { status: "grounded", method: "ai_selected", highlights: ["F2"] });
  assert.equal(bodies.length, 1);
  const [system, user] = JSON.parse(bodies[0]!).input as { content: string }[];
  assert.match(system!.content, /^Select up to 3 highlights /);
  // Finance focus first, then the monthly routine. Saved preferences themselves never leave the server.
  assert.deepEqual((JSON.parse(user!.content) as { id: string }[]).map(({ id }) => id), ["F2", "F3", "F4", "F5", "F1"]);
  assert.doesNotMatch(bodies[0]!, /finance|operations|brief|standard|weekly|monthly"|reportingFocus|summaryLength|reportingRoutine/);

  reply = { highlightIds: ["F2", "F3", "F4", "F5"] };
  const tooMany = await readNeoProgrammeInsights(db, actor, input, { now: NOW, selectHighlights: createNeoInsightSelectorFromEnv(providerEnv) });
  assert.deepEqual(tooMany.explanation, { status: "grounded", method: "recorded_facts", highlights: ["F2", "F3", "F4"] });

  const withdrawn = await readNeoProgrammeInsights(db, actor, input, {
    now: NOW,
    selectHighlights: async (facts) => { await withdrawFocus(); return [facts[0]!.id]; },
  });
  // The fallback uses the memory left after withdrawal: the monthly routine only.
  assert.deepEqual(withdrawn.explanation, { status: "grounded", method: "recorded_facts", highlights: ["F5", "F1", "F2"] });
});

test("matches scoped registrations, records and ledger evidence, with exact counts and current-month exclusion", async () => {
  const actor = await owner("+2348016500001");
  const other = await owner("+2348016500002");
  const league = await programme(actor, "league", "North League");
  const empty = await programme(actor, "empty", "South Academy");
  const foreign = await programme(other, "foreign", "Foreign workspace");
  await db.execute("UPDATE neo_programme_instances SET status = 'open', effective_max_applications = 4, closes_at = $1 WHERE id = $2", [DEADLINE, league.id]);

  const first = await application(actor, league.id, "approved", JAN, KEY);
  const second = await application(actor, league.id, "approved", FEB, KEY);
  const candidate = await application(actor, league.id, "changes_requested", FEB, KEY, "other_form");
  await application(actor, league.id, "submitted", FEB);
  await application(actor, league.id, "withdrawn", FEB, KEY);
  await application(actor, league.id, "draft", STALE, KEY);
  await application(actor, league.id, "draft", RECENT, KEY);
  const foreignId = await application(other, foreign.id, "approved", FEB, KEY);
  await capture([other.workspaceId, foreign.id, foreignId], 888_888, FEB, false);
  const firstScope = [actor.workspaceId, league.id, first];
  const firstIntent = await capture(firstScope, 4_000_000, JAN);
  await refund(firstScope, firstIntent, 1_000_000);
  await capture([actor.workspaceId, league.id, second], 10_000_000, FEB);
  await capture([actor.workspaceId, league.id, candidate], 700, FEB, false);
  await addRecord(actor, league.id, JAN);
  await addRecord(actor, league.id, FEB);
  await addRecord(actor, league.id, FEB);
  await addRecord(actor, league.id, FEB, true);
  await addRecord(actor, league.id, NOW);
  await addRecord(other, foreign.id, FEB);

  const input = request([league.id, empty.id]);
  const result = await readNeoProgrammeInsights(db, actor, input, { now: NOW });
  assert.deepEqual(await readNeoProgrammeInsights(db, actor, input, { now: NOW }), result);
  assert.deepEqual(result.facts.map(({ kind, sourceCount }) => [kind, sourceCount]), [
    ["duplicate_registration", 3], ["stale_drafts", 7], ["changes_requested", 7], ["capacity", 8],
    ["registration_window", 1], ["payment_evidence_gaps", 4], ["balance_coverage", 4], ["outstanding_balance", 3],
    ["monthly_comparison", 2], ["monthly_comparison", 3], ["monthly_comparison", 3],
  ]);
  assert.deepEqual(result.facts.map(({ statement }) => statement), [
    "Matching registration keys appear in 1 group covering 2 registrations. Each group is within one form.",
    "Saved application drafts without an update for at least 7 days (1).",
    "Applications waiting for requested changes (1).",
    "4 of 4 application places are occupied.",
    `The recorded registration deadline is within 7 days, at ${DEADLINE}.`,
    "The selected period has 1 unallocated receipt, 0 unlinked refunds and 0 legacy events to review.",
    "Excluded 1 of 4 payable applications from the balance because their payment evidence needs review.",
    "The outstanding balance across 2 applications is 17000000 NGN minor units.",
    "Approved applications: 1 in 2026-01 and 1 in 2026-02.",
    "Active records created: 1 in 2026-01 and 2 in 2026-02.",
    "Net payment movements in NGN minor units: 4000000 in 2026-01 and 9000000 in 2026-02.",
  ]);
  assert.doesNotMatch(JSON.stringify(result), /sensitive@example|888888|Foreign workspace|South Academy|aaaaaa/);
  assert.equal(result.months.at(-1)?.inProgress, true);
  assert.ok(result.facts.every((fact) => fact.instanceId === league.id && fact.source.length > 0));

  const recordOnly = await readNeoProgrammeInsights(db, actor, request([league.id], ["records"]), { now: NOW });
  assert.deepEqual(recordOnly.facts.map((fact) => fact.kind), ["monthly_comparison"]);
  const revenueOnly = await readNeoProgrammeInsights(db, actor, request([league.id], ["revenue"]), { now: NOW });
  assert.deepEqual(revenueOnly.facts.map((fact) => fact.kind), ["payment_evidence_gaps", "monthly_comparison"]);
});

test("does not offset one instalment with another or report unused capacity and distant deadlines", async () => {
  const actor = await owner("+2348016500003");
  const academy = await programme(actor, "instalments", "Academy instalments", true);
  await db.execute("UPDATE neo_programme_instances SET status = 'open', closes_at = $1 WHERE id = $2",
    ["2026-03-17T00:00:00.001Z", academy.id]);
  const id = await application(actor, academy.id, "submitted", JAN);
  await capture([actor.workspaceId, academy.id, id], 7_000_000, JAN, true, "first");
  const input = request([academy.id], ["revenue", "completion"]);
  const result = await readNeoProgrammeInsights(db, actor, input, { now: NOW });
  assert.deepEqual(result.facts.map(({ kind, sourceCount, statement }) => [kind, sourceCount, statement]), [
    ["outstanding_balance", 1, "The outstanding balance across 1 application is 10000000 NGN minor units."],
  ]);
});

test("balances ignore retired slots and exclude other currencies and unmatched refunds", async () => {
  const actor = await owner("+2348016500012");
  const academy = await programme(actor, "mixed-evidence", "Mixed evidence academy", true);
  const pay = async (status: string, amount: number, instalment: string) => {
    const scope = [actor.workspaceId, academy.id, await application(actor, academy.id, status, JAN)];
    return { scope, intent: await capture(scope, amount, JAN, true, instalment) };
  };
  await pay("approved", 5_000_000, "retired");
  const refunded = await pay("submitted", 5_000_000, "first");
  await refund(refunded.scope, refunded.intent, 2_000_000);
  const unmatched = await pay("approved", 5_000_000, "first");
  for (const { scope, intent } of [unmatched, await pay("withdrawn", 5_000_000, "first")]) {
    await db.execute(`INSERT INTO neo_programme_payment_refunds
      (intent_id, workspace_id, instance_id, submission_id, provider, provider_case_reference, matched_transaction, amount_minor_units, currency, recorded_at)
      VALUES ($1,$2,$3,$4,'synthetic',$1,FALSE,100,'NGN',$5)`, [intent, ...scope, FEB]);
  }
  const foreign = await application(actor, academy.id, "approved", JAN);
  await db.execute(`INSERT INTO neo_programme_payment_intents
    (id, workspace_id, instance_id, submission_id, rule_key, instalment_key, operation_key, provider, provider_reference, amount_minor_units, currency, status, expires_at, created_at)
    VALUES ($1,$2,$3,$4,'tuition','first',$1,'synthetic',$1,5000000,'USD','expired',$5,$6)`,
  [randomUUID(), actor.workspaceId, academy.id, foreign, DEADLINE, JAN]);

  const result = await readNeoProgrammeInsights(db, actor, request([academy.id], ["revenue", "completion"]), { now: NOW });
  assert.deepEqual(result.facts.filter(({ kind }) => /balance/.test(kind)).map(({ sourceCount, statement }) => [sourceCount, statement]), [
    [4, "Excluded 2 of 4 payable applications from the balance because their payment evidence needs review."],
    [2, "The outstanding balance across 2 applications is 27000000 NGN minor units."],
  ]);
});

test("reading balances does not compare every payment with every other payment", async (t) => {
  const actor = await owner("+2348016500013");
  const league = await programme(actor, "many-payments", "Large league");
  const scope = [actor.workspaceId, league.id];
  const paid = 300;
  await db.transaction(async (tx) => {
    await tx.execute(`INSERT INTO neo_programme_submissions
      (id, workspace_id, instance_id, kind, record_key, answers_json, status, submitted_at, decided_at, created_by_user_id, created_at, updated_at)
      SELECT $2 || n, $1, $2, 'application', 'team', '{}', 'approved', $4, $4, $3, $4, $4 FROM generate_series(1, $5::int) n`,
    [...scope, actor.actorUserId, JAN, paid]);
    await tx.execute(`INSERT INTO neo_programme_payment_intents
      (id, workspace_id, instance_id, submission_id, rule_key, operation_key, provider, provider_reference, amount_minor_units, currency, status, expires_at, created_at)
      SELECT id, workspace_id, instance_id, id, 'team_fee', id, 'synthetic', id, 4000000, 'NGN', 'confirmed', $3, $4
      FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2`, [...scope, DEADLINE, JAN]);
    await tx.execute(`INSERT INTO neo_programme_payment_events
      (id, workspace_id, instance_id, submission_id, provider_event_key, status, amount_minor_units, currency, occurred_at, recorded_at)
      SELECT id, workspace_id, instance_id, id, id, 'verified', 4000000, 'NGN', $3, $3
      FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2`, [...scope, JAN]);
    await tx.execute(`INSERT INTO neo_programme_payment_receipts
      (intent_id, workspace_id, instance_id, submission_id, provider, provider_event_id, provider_transaction_id, amount_minor_units, currency,
        disposition, allocated_event_id, confirmed_at, recorded_at)
      SELECT id, workspace_id, instance_id, id, 'synthetic', id, id, 4000000, 'NGN', 'allocated', id, $3, $3
      FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2`, [...scope, JAN]);
  });

  const queryOne = db.queryOne.bind(db);
  let statement: [string, unknown[]] | undefined;
  t.mock.method(db, "queryOne", (sql: string, params: unknown[] = []) => {
    if (sql.includes("AS outstanding")) statement = [sql, params];
    return queryOne(sql, params);
  });
  const result = await readNeoProgrammeInsights(db, actor, request([league.id], ["revenue", "completion"]), { now: NOW });
  assert.equal(result.facts.find(({ kind }) => kind === "outstanding_balance")?.statement,
    "The outstanding balance across 300 applications is 1800000000 NGN minor units.");

  type Plan = { "Actual Rows": number; "Actual Loops": number; "Rows Removed by Filter"?: number; "Rows Removed by Join Filter"?: number; Plans?: Plan[] };
  const rowsHandled = (plan: Plan): number => plan["Actual Loops"]
    * (plan["Actual Rows"] + (plan["Rows Removed by Filter"] ?? 0) + (plan["Rows Removed by Join Filter"] ?? 0))
    + (plan.Plans ?? []).reduce((sum, child) => sum + rowsHandled(child), 0);
  assert.ok(statement);
  const explained = await queryOne<{ "QUERY PLAN": [{ Plan: Plan }] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement[0]}`, statement[1]);
  const rows = rowsHandled(explained!["QUERY PLAN"][0].Plan);
  assert.ok(rows < paid * 60, `The balance statement handled ${rows} rows for ${paid} payments.`);
});

test("payment review excludes each payable application once and matches payment export", async () => {
  const actor = await owner("+2348016500009");
  const league = await programme(actor, "checkout-review", "Checkout review league");
  const future = "2099-01-01T00:00:00.000Z";
  const addCheckout = async (applicationId: string, status: string, issued: boolean, expiresAt = future, providerState?: string) => {
    const id = randomUUID();
    await db.execute(`INSERT INTO neo_programme_payment_intents
      (id, workspace_id, instance_id, submission_id, rule_key, operation_key, provider, provider_reference,
       amount_minor_units, currency, status, checkout_issued_at, expires_at, created_at, provider_state)
      VALUES ($1,$2,$3,$4,'team_fee',$1,'synthetic',$1,10000000,'NGN',$5,$6,$7,$8,$9)`,
    [id, actor.workspaceId, league.id, applicationId, status, issued ? JAN : null, expiresAt, JAN, providerState ?? null]);
  };

  const reviewed = await application(actor, league.id, "submitted", JAN);
  await addCheckout(reviewed, "review", true, future, "verification_unavailable");
  await addCheckout(reviewed, "cancelled", true);
  const expectedExportCounts = new Map([[reviewed, 2]]);
  for (const [status, issued, expiresAt, providerState, pending] of [
    ["initializing", false, future, null, 1],
    ["pending", true, NOW, null, 1],
    ["cancelled", true, future, null, 1],
    ["pending", true, future, null, 0],
    ["cancelled", true, future, "fully_refunded", 0],
    ["cancelled", false, future, null, 0],
  ] as const) {
    const id = await application(actor, league.id, "submitted", JAN);
    await addCheckout(id, status, issued, expiresAt, providerState ?? undefined);
    expectedExportCounts.set(id, pending);
  }
  const withdrawn = await application(actor, league.id, "withdrawn", JAN);
  await addCheckout(withdrawn, "review", true);
  expectedExportCounts.set(withdrawn, 1);

  const earlier = "2025-12-31T00:00:00.000Z";
  const legacy = await application(actor, league.id, "under_review", earlier);
  const legacyScope = [actor.workspaceId, league.id, legacy];
  await event(legacyScope, 100, "verified", earlier);
  await event(legacyScope, 50, "refunded", earlier);
  expectedExportCounts.set(legacy, 1);

  for (const [matched, amount, pending] of [[false, 100, 2], [true, 50, 1], [true, 100, 0]] as const) {
    const id = await application(actor, league.id, "approved", earlier);
    const scope = [actor.workspaceId, league.id, id];
    const intent = await capture(scope, 100, earlier, false);
    await db.execute(`INSERT INTO neo_programme_payment_refunds
      (intent_id, workspace_id, instance_id, submission_id, provider, provider_case_reference, provider_transaction_id,
       matched_transaction, amount_minor_units, currency, recorded_at)
      VALUES ($1,$2,$3,$4,'synthetic',$1,$1,$5,$6,'NGN',$7)`, [intent, ...scope, matched, amount, earlier]);
    expectedExportCounts.set(id, pending);
  }

  const summary = await exportNeoProgrammePaymentSummary(db, { ...actor, instanceId: league.id });
  assert.deepEqual(new Map(summary.rows.map(({ submissionId, pendingReconciliation }) => [submissionId, pendingReconciliation])),
    expectedExportCounts);
  const result = await readNeoProgrammeInsights(db, actor, request([league.id], ["completion", "revenue"]), { now: NOW });
  assert.deepEqual(result.facts.map(({ kind, sourceCount, statement }) => [kind, sourceCount, statement]), [
    ["balance_coverage", 11, "Excluded 7 of 11 payable applications from the balance because their payment evidence needs review."],
    ["outstanding_balance", 4, "The outstanding balance across 4 applications is 40000000 NGN minor units."],
  ]);
});

function changeBeforeReportLock(t: TestContext, table: string, change: () => Promise<unknown>) {
  const query = db.query.bind(db);
  const activity = { locks: 0, conflicts: 0 };
  t.mock.method(db, "query", async (sql: string, params?: unknown[]) => {
    if (!sql.includes(`FROM ${table} `) || !sql.endsWith("FOR SHARE")) return query(sql, params);
    if (++activity.locks === 1) {
      // Fix the read snapshot before the other connection commits its change.
      await query("SELECT id FROM neo_workspaces WHERE id = $1", [params?.[0]]);
      await change();
    }
    try {
      return await query(sql, params);
    } catch (error) {
      if ((error as { code?: string }).code === "40001") activity.conflicts++;
      throw error;
    }
  });
  return activity;
}

test("concurrent report and access changes retry from a fresh PostgreSQL snapshot", async (t) => {
  const actor = await owner("+2348016500010");
  const league = await programme(actor, "concurrency", "Old League name");
  await application(actor, league.id, "changes_requested", FEB);
  const phone = "+2348016500011";
  const reviewer = await createUser(db, { phoneNumber: phone, name: "Reviewer", roles: ["buyer"] });
  const invitation = await createNeoWorkspaceInvitation(db, {
    ...actor, invitedPhoneNumber: phone, roleKey: "reviewer", scopes: [{ type: "application", ref: league.definitionId }],
    expiresAt: "2026-01-15T00:00:00.000Z", now: JAN,
  });
  const { member } = await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: invitation.token, now: JAN });
  const participant = await verifiedHomesParticipant(db, phone);
  const session = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: phone, platform: "web" });
  const cookie = homesMobileSessionCookie(session.token).split(";")[0];
  const path = `/workspace/reports/${actor.workspaceId}?view=insights&from=2026-01&through=2026-02&programme=${league.id}&metric=completion`;
  let selectorCalls = 0;
  const selectInsightHighlights: NeoInsightSelector = async () => { selectorCalls++; return ["F1"]; };
  const readPage = () => webResponseForRequest(db, env, "GET", path, undefined, { cookie, selectInsightHighlights });
  const current = await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema");
  assert.ok(current);
  assert.match(current.schema, /^neo_test_/);
  const writer = openDatabase(testPostgresDatabaseUrl(), { schema: current.schema, dropSchemaOnClose: false });
  try {
    await t.test("concurrent programme update returns the new name", async (t) => {
      const activity = changeBeforeReportLock(t, "neo_programme_instances", () =>
        writer.execute("UPDATE neo_programme_instances SET name = $1 WHERE workspace_id = $2 AND id = $3",
          ["Renamed League", actor.workspaceId, league.id]));
      const response = await readPage();
      assert.equal(response?.status, 200);
      assert.match(String(response?.body), /Renamed League/);
      assert.doesNotMatch(String(response?.body), /Old League name/);
      assert.deepEqual(activity, { locks: 2, conflicts: 1 });
      assert.equal(selectorCalls, 1);
    });
    await t.test("concurrent membership revocation refuses the signed request before explanation", async (t) => {
      const activity = changeBeforeReportLock(t, "neo_workspace_members", () =>
        revokeNeoWorkspaceMember(writer, { ...actor, memberId: member.id, now: NOW }));
      const response = await readPage();
      assert.equal(response?.status, 404);
      assert.doesNotMatch(String(response?.body), /Renamed League|waiting for requested changes/);
      assert.deepEqual(activity, { locks: 2, conflicts: 1 });
      assert.equal(selectorCalls, 1);
    });
  } finally {
    await writer.close();
  }
});

test("allows cited AI highlights and falls back on invented content, malformed results or provider failure", async () => {
  const actor = await owner("+2348016500004");
  const league = await programme(actor, "insights", "<North> League");
  await application(actor, league.id, "draft", STALE);
  await application(actor, league.id, "changes_requested", FEB);
  const input = request([league.id], ["completion"]);
  const selection = await readNeoProgrammeInsights(db, actor, input, { now: NOW, selectHighlights: async (facts) => {
    assert.deepEqual(facts, [
      { id: "F1", kind: "stale_drafts", confidence: "review_signal", sourceCount: 2 },
      { id: "F2", kind: "changes_requested", confidence: "recorded", sourceCount: 2 },
    ]);
    return ["F2", "F1"];
  } });
  assert.deepEqual(selection.explanation, { status: "grounded", method: "ai_selected", highlights: ["F2", "F1"] });
  for (const selectHighlights of [
    async () => ["F1", "F99"],
    async () => ["F1", "F1"],
    async () => Array(1),
    async () => ({ ids: ["F1"], story: "<script>prediction()</script>" }),
    async () => { throw new Error("provider failure"); },
  ]) {
    const fallback = await readNeoProgrammeInsights(db, actor, input, { now: NOW, selectHighlights });
    assert.deepEqual(fallback.explanation, { status: "grounded", method: "recorded_facts", highlights: ["F1", "F2"] });
    assert.deepEqual(fallback.facts, selection.facts);
  }
});

test("refuses insufficient or unauthorized selections before the selector and checks signed web results", async () => {
  const actor = await owner("+2348016500005");
  const privateActor = await owner("+2348016500006");
  const phone = "+2348016500007";
  const reviewer = await createUser(db, { phoneNumber: phone, name: "Reviewer", roles: ["buyer"] });
  const league = await programme(actor, "review", "<North> League");
  const second = await programme(actor, "second", "Private programme");
  const foreign = await programme(privateActor, "private", "Foreign workspace");
  const invitation = await createNeoWorkspaceInvitation(db, { ...actor, invitedPhoneNumber: phone, roleKey: "reviewer",
    scopes: [{ type: "application", ref: league.definitionId }], expiresAt: "2026-01-15T00:00:00.000Z", now: JAN });
  await acceptNeoWorkspaceInvitation(db, { actorUserId: reviewer.id, token: invitation.token, now: JAN });
  const limited = { ...actor, actorUserId: reviewer.id };
  const branchPhone = "+2348016500008";
  const branchUser = await createUser(db, { phoneNumber: branchPhone, name: "Branch reviewer", roles: ["buyer"] });
  const branchInvite = await createNeoWorkspaceInvitation(db, { ...actor, invitedPhoneNumber: branchPhone, roleKey: "branch_manager",
    scopes: [{ type: "branch", ref: "north" }], expiresAt: "2026-01-15T00:00:00.000Z", now: JAN });
  await acceptNeoWorkspaceInvitation(db, { actorUserId: branchUser.id, token: branchInvite.token, now: JAN });
  let selectorCalls = 0;
  const selectHighlights: NeoInsightSelector = async () => { selectorCalls++; return ["F1"]; };
  const options = { now: NOW, selectHighlights };
  const empty = await readNeoProgrammeInsights(db, limited, request([league.id], ["completion"]), options);
  assert.equal(empty.explanation.status, "insufficient_evidence");
  assert.deepEqual(empty.facts, []);
  await assert.rejects(readNeoProgrammeInsights(db, limited, request([second.id], ["completion"]), options), { code: "forbidden" });
  await assert.rejects(readNeoProgrammeInsights(db, limited, request([league.id], ["revenue"]), options), { code: "forbidden" });
  await assert.rejects(readNeoProgrammeInsights(db, limited, request([league.id], ["records"]), options), { code: "forbidden" });
  await assert.rejects(readNeoProgrammeInsights(db, actor, request([league.id, foreign.id], ["completion"]), options), { code: "not_found" });
  await assert.rejects(readNeoProgrammeInsights(db, { ...actor, actorUserId: branchUser.id },
    request([league.id], ["completion"]), options), { code: "forbidden" });
  assert.equal(selectorCalls, 0);

  await application(actor, league.id, "changes_requested", FEB);
  await application(actor, second.id, "changes_requested", FEB);
  const participant = await verifiedHomesParticipant(db, phone);
  const session = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: phone, platform: "web" });
  const cookie = homesMobileSessionCookie(session.token).split(";")[0];
  const endpoint = `/workspace/reports/${actor.workspaceId}?view=insights&from=2026-01&through=2026-02&programme=`;
  const scoped = `${endpoint}${league.id}&metric=completion`;
  const webRequest = { cookie, selectInsightHighlights: selectHighlights };
  assert.equal((await webResponseForRequest(db, env, "GET", scoped))?.status, 401);
  for (const path of [`${endpoint}${second.id}&metric=completion`, `${endpoint}${foreign.id}&metric=completion`, `${scoped}&metric=revenue`]) {
    const denied = await webResponseForRequest(db, env, "GET", path, undefined, webRequest);
    assert.equal(denied?.status, 404);
    assert.doesNotMatch(String(denied?.body), /Private programme|Foreign workspace|waiting/);
  }
  assert.equal(selectorCalls, 0);
  const page = await webResponseForRequest(db, env, "GET", scoped, undefined, webRequest);
  assert.equal(page?.status, 200);
  assert.equal(page.headers?.["Cache-Control"], "private, no-store");
  assert.match(String(page.body), /&lt;North&gt; League/);
  assert.match(String(page.body), /Current application submissions · 1 checked/);
  assert.doesNotMatch(String(page.body), /Private programme|Foreign workspace|sensitive@example/);
  const json = await webResponseForRequest(db, env, "GET", `${scoped}&format=json`, undefined, webRequest);
  assert.equal(json?.status, 200);
  assert.equal(JSON.parse(String(json.body)).explanation.method, "ai_selected");
  assert.equal(selectorCalls, 1);
  assert.equal((await webResponseForRequest(db, env, "GET", scoped.replace("2026-02", "2099-02"), undefined, webRequest))?.status, 400);
  assert.equal(selectorCalls, 1);
});

test("reuses a selection only for the same workspace and unchanged facts, including concurrent reads", async (t) => {
  const actor = await owner("+2348016500111");
  const otherActor = await owner("+2348016500112");
  const league = await programme(actor, "cache-insights", "Same League");
  const otherLeague = await programme(otherActor, "cache-insights", "Same League");
  await application(actor, league.id, "changes_requested", FEB);
  await application(otherActor, otherLeague.id, "changes_requested", FEB);
  let calls = 0;
  let release!: () => void;
  const providerPending = new Promise<void>((resolve) => { release = resolve; });
  let markBothFactsRead!: () => void;
  const bothFactsRead = new Promise<void>((resolve) => { markBothFactsRead = resolve; });
  let reads = 0;
  const transaction = db.transaction.bind(db);
  t.mock.method(db, "transaction", async (operation: Parameters<AppDatabase["transaction"]>[0]) => {
    const result = await transaction(operation);
    if (++reads === 2) markBothFactsRead();
    return result;
  });
  const selectHighlights: NeoInsightSelector = async () => {
    calls++;
    await providerPending;
    return ["F1"];
  };
  const options = { now: NOW, selectHighlights };
  const input = request([league.id], ["completion"]);
  const firstRead = readNeoProgrammeInsights(db, actor, input, options);
  const secondRead = readNeoProgrammeInsights(db, actor, input, options);
  await bothFactsRead;
  // Let both requests reach the selector while the first provider call is still pending.
  await new Promise<void>((resolve) => setImmediate(resolve));
  release();
  const [first, second] = await Promise.all([firstRead, secondRead]);
  assert.equal(first.explanation.method, "ai_selected");
  assert.deepEqual(second.explanation, first.explanation);
  assert.equal(calls, 1);

  const replay = await readNeoProgrammeInsights(db, actor, input, options);
  assert.deepEqual(replay.explanation, first.explanation);
  assert.equal(calls, 1);
  const other = await readNeoProgrammeInsights(db, otherActor, request([otherLeague.id], ["completion"]), options);
  const factContent = (facts: typeof first.facts) => facts.map(({ instanceId: _instanceId, ...fact }) => fact);
  assert.deepEqual(factContent(other.facts), factContent(first.facts));
  assert.equal(other.explanation.method, "ai_selected");
  assert.equal(calls, 2);

  await application(actor, league.id, "changes_requested", FEB);
  const changed = await readNeoProgrammeInsights(db, actor, input, options);
  assert.notDeepEqual(changed.facts, first.facts);
  assert.equal(changed.explanation.method, "ai_selected");
  assert.equal(calls, 3);
});

test("a failing log sink still returns the recorded-facts fallback", async (t) => {
  const actor = await owner("+2348016500113");
  await activateAiPlan(actor);
  const league = await programme(actor, "log-sink-insights", "Log Sink League");
  await application(actor, league.id, "changes_requested", FEB);
  t.mock.method(globalThis, "fetch", async () => Response.json({ output_text: JSON.stringify({ highlightIds: ["F99"] }), usage: providerUsage }));
  let logged = 0;
  const selectHighlights = createNeoInsightSelectorFromEnv({
    ...env, PROCESS_ROLE: "web", MOCK_AI_PROVIDER: false, OPENAI_API_KEY: "mock-insights-key",
    AI_DRAFT_BASE_URL: "https://planner.example.test", AI_DRAFT_MODEL: "test-insight-model",
  } as RuntimeEnv, () => { logged++; throw new Error("log sink unavailable"); });
  assert.ok(selectHighlights);
  const result = await readNeoProgrammeInsights(db, actor, request([league.id], ["completion"]), { now: NOW, selectHighlights });
  assert.equal(result.explanation.method, "recorded_facts");
  assert.equal(logged, 1);
});

test("insight provider calls settle once, respect model and plan limits, and isolate workspaces", async (t) => {
  async function scenario(phone: string, allowance?: number) {
    const actor = await owner(phone);
    await activateAiPlan(actor, allowance);
    const league = await programme(actor, "metered-insights", "Metered League");
    await application(actor, league.id, "draft", STALE);
    await application(actor, league.id, "changes_requested", FEB);
    const participant = await verifiedHomesParticipant(db, phone);
    const session = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: phone, platform: "web" });
    return { actor, league, input: request([league.id], ["completion"]), cookie: homesMobileSessionCookie(session.token).split(";")[0] };
  }
  const first = await scenario("+2348016500114");
  const other = await scenario("+2348016500115");
  const limited = await scenario("+2348016500116", 1);
  const wide = await scenario("+2348016500117");
  const provider = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ output_text: JSON.stringify({ highlightIds: ["F2"] }), usage: providerUsage }));
  const providerEnv = { ...env, MOCK_AI_PROVIDER: false, OPENAI_API_KEY: "mock-insights-key",
    AI_DRAFT_BASE_URL: "https://planner.example.test" } as RuntimeEnv;
  const read = (scope: typeof first, selectHighlights: NeoInsightSelector | undefined) =>
    readNeoProgrammeInsights(db, scope.actor, scope.input, { now: NOW, selectHighlights });
  const selector = createNeoInsightSelectorFromEnv(providerEnv);
  const ai = { status: "grounded", method: "ai_selected", highlights: ["F2"] };
  const fallback = { status: "grounded", method: "recorded_facts", highlights: ["F1", "F2"] };
  assert.deepEqual((await read(first, selector)).explanation, ai);
  const usage = await modelUsage(first.actor);
  assert.deepEqual(usage.map(({ source }) => source), ["neo_model_reservation", "neo_model_settlement"]);
  assert.equal(usage.reduce((total, { delta }) => total + delta, 0), 42);
  assert.deepEqual((await read(first, selector)).explanation, ai);
  assert.deepEqual(await modelUsage(first.actor), usage);
  assert.equal(provider.mock.callCount(), 1);

  const tightPolicy = { ...modelBudget, goal: { ...modelBudget.goal, tokens: usage[0]!.delta } };
  const refusals: unknown[] = [];
  const tightSelector = createNeoInsightSelectorFromEnv({ ...providerEnv, NEO_MODEL_BUDGET: JSON.stringify(tightPolicy) },
    (event) => refusals.push(event.reason));
  assert.deepEqual((await read(first, tightSelector)).explanation, fallback);
  assert.deepEqual(await modelUsage(first.actor), usage);
  assert.deepEqual((await read(limited, tightSelector)).explanation, fallback);
  assert.deepEqual(await modelUsage(limited.actor), []);
  const page = await webResponseForRequest(db, providerEnv, "GET",
    `/workspace/reports/${limited.actor.workspaceId}?view=insights&from=2026-01&through=2026-02&metric=completion&programme=${limited.input.selection.instanceIds[0]}`,
    undefined, { cookie: limited.cookie, selectInsightHighlights: tightSelector });
  assert.equal(page?.status, 200);
  assert.match(String(page.body), /waiting for requested changes/);
  assert.equal(provider.mock.callCount(), 1);

  assert.deepEqual((await read(other, tightSelector)).explanation, ai);
  assert.deepEqual(await modelUsage(other.actor), usage);
  assert.equal(provider.mock.callCount(), 2);
  // The page read reuses the short-lived fallback for the same facts, so it logs no new refusal.
  assert.deepEqual(refusals, ["budget_unavailable", "plan_limit"]);

  // Later the same day the goal is still exhausted, including for a report that covers the current month.
  const laterSelector = createNeoInsightSelectorFromEnv({ ...providerEnv, NEO_MODEL_BUDGET: JSON.stringify(tightPolicy) });
  const later = await readNeoProgrammeInsights(db, first.actor, first.input, { now: "2026-03-10T15:00:00.000Z", selectHighlights: laterSelector });
  assert.equal(later.explanation.method, "recorded_facts");
  assert.equal(provider.mock.callCount(), 2);
  // The goal allowance resets on the next UTC day.
  const nextDaySelector = createNeoInsightSelectorFromEnv({ ...providerEnv, NEO_MODEL_BUDGET: JSON.stringify(tightPolicy) });
  const nextDay = await readNeoProgrammeInsights(db, first.actor, first.input, { now: "2026-03-11T00:00:00.000Z", selectHighlights: nextDaySelector });
  assert.deepEqual(nextDay.explanation, ai);
  assert.equal((await modelUsage(first.actor)).length, usage.length * 2);
  const goals = await db.query<{ goal: string }>(`SELECT DISTINCT model_goal_key AS goal FROM neo_billing_usage_events
    WHERE workspace_id = $1 AND metric = 'ai_units'`, [first.actor.workspaceId]);
  assert.equal(goals.length, 2);
  assert.equal(provider.mock.callCount(), 3);

  // A wider shared output ceiling still reserves only the 128 output tokens this request can use.
  const widePolicy = { ...modelBudget, primary: { ...modelBudget.primary, maximumOutputTokens: 4_000 } };
  const wideSelector = createNeoInsightSelectorFromEnv({ ...providerEnv, NEO_MODEL_BUDGET: JSON.stringify(widePolicy) });
  assert.deepEqual((await read(wide, wideSelector)).explanation, ai);
  assert.deepEqual((await modelUsage(wide.actor)).map(({ delta }) => delta), usage.map(({ delta }) => delta));
  const wideRequest = JSON.parse(String((provider.mock.calls.at(-1)!.arguments[1] as RequestInit).body));
  assert.equal(wideRequest.max_output_tokens, 128);

  // The cap also applies to the fallback route, and a smaller configured ceiling is kept.
  const fallbackScope = await scenario("+2348016500120");
  const fallbackPolicy = { ...modelBudget,
    primary: { ...modelBudget.primary, maximumInputTokens: 10, inputNanosPerToken: 2, outputNanosPerToken: 2 },
    fallback: { ...modelBudget.primary, model: "test-insight-fallback", maximumOutputTokens: 4_000 } };
  const fallbackSelector = createNeoInsightSelectorFromEnv({ ...providerEnv, NEO_MODEL_BUDGET: JSON.stringify(fallbackPolicy) });
  assert.deepEqual((await read(fallbackScope, fallbackSelector)).explanation, ai);
  assert.equal((await modelUsage(fallbackScope.actor)).find(({ source }) => source === "neo_model_reservation")?.delta, usage[0]!.delta);
  const fallbackRequest = JSON.parse(String((provider.mock.calls.at(-1)!.arguments[1] as RequestInit).body));
  assert.equal(fallbackRequest.model, "test-insight-fallback");
  assert.equal(fallbackRequest.max_output_tokens, 128);
  const smallScope = await scenario("+2348016500121");
  const smallPolicy = { ...modelBudget, primary: { ...modelBudget.primary, maximumOutputTokens: 64 } };
  const smallSelector = createNeoInsightSelectorFromEnv({ ...providerEnv, NEO_MODEL_BUDGET: JSON.stringify(smallPolicy) });
  assert.deepEqual((await read(smallScope, smallSelector)).explanation, ai);
  assert.equal((await modelUsage(smallScope.actor)).find(({ source }) => source === "neo_model_reservation")?.delta, usage[0]!.delta - 64);
  assert.equal(JSON.parse(String((provider.mock.calls.at(-1)!.arguments[1] as RequestInit).body)).max_output_tokens, 64);

  // A report reader without workspace-wide programme management keeps the recorded highlights.
  // Permission is checked before any plan or budget, so this workspace needs no AI plan.
  const readerOwner = await owner("+2348016500119");
  const readerLeague = await programme(readerOwner, "reader-insights", "Reader League");
  await application(readerOwner, readerLeague.id, "changes_requested", FEB);
  const readerPhone = "+2348016500118";
  const reader = await createUser(db, { phoneNumber: readerPhone, name: "Report reader", roles: ["buyer"] });
  const invitation = await createNeoWorkspaceInvitation(db, {
    ...readerOwner, invitedPhoneNumber: readerPhone, roleKey: "reviewer", scopes: [{ type: "application", ref: readerLeague.definitionId }],
    expiresAt: "2026-01-15T00:00:00.000Z", now: JAN,
  });
  await acceptNeoWorkspaceInvitation(db, { actorUserId: reader.id, token: invitation.token, now: JAN });
  const readerReasons: unknown[] = [];
  const readerSelector = createNeoInsightSelectorFromEnv(providerEnv, (event) => readerReasons.push(event.reason));
  const readerView = await readNeoProgrammeInsights(db, { workspaceId: readerOwner.workspaceId, actorUserId: reader.id },
    request([readerLeague.id], ["completion"]), { now: NOW, selectHighlights: readerSelector });
  assert.equal(readerView.explanation.method, "recorded_facts");
  assert.deepEqual(readerReasons, ["not_permitted"]);
  assert.deepEqual(await modelUsage(readerOwner), []);
  assert.equal(provider.mock.callCount(), 6);
});

test("standard HTTP server selects only recorded insight references and falls back without a planner or on invented output", async (t) => {
  const phone = "+2348016500101";
  const actor = await owner(phone);
  await activateAiPlan(actor);
  const outsider = await owner("+2348016500102");
  const league = await programme(actor, "startup-insights", "Startup League");
  const foreign = await programme(outsider, "startup-foreign", "Foreign Startup League");
  await application(actor, league.id, "draft", JAN);
  await application(actor, league.id, "changes_requested", FEB);
  await application(outsider, foreign.id, "changes_requested", FEB);
  const participant = await verifiedHomesParticipant(db, phone);
  const session = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: phone, platform: "web" });
  const cookie = homesMobileSessionCookie(session.token).split(";")[0]!;
  const endpoint = `/workspace/reports/${actor.workspaceId}?view=insights&format=json&from=2026-01&through=2026-02&metric=completion`;

  const events: Record<string, unknown>[] = [];
  const observability = createObservability({ write: (line) => {
    const { timestamp, ...event } = JSON.parse(line);
    if (event.event === "insight_planner.fallback") events.push(event);
  } });
  async function start(subtest: TestContext, overrides: Partial<RuntimeEnv> = {}) {
    const server = createAppServer({ db, observability, env: { ...env, PROCESS_ROLE: "web", ...overrides } });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    subtest.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}${endpoint}`;
  }

  for (const [name, overrides, method, highlights] of [
    ["configured mock", {}, "ai_selected", ["F2", "F1"]],
    ["no provider", { AI_DRAFT_PROVIDER: "disabled" }, "recorded_facts", ["F1", "F2"]],
  ] as const) {
    await t.test(name, async (subtest) => {
      const url = await start(subtest, overrides);
      const usageBefore = await modelUsage(actor);
      const response = await fetch(`${url}&programme=${league.id}`, { headers: { cookie } });
      assert.equal(response.status, 200);
      const body = JSON.parse(await response.text());
      assert.deepEqual(body.explanation, { status: "grounded", method, highlights });
      assert.deepEqual(body.facts.map(({ id, source, sourceCount }: { id: string; source: string; sourceCount: number }) =>
        [id, source, sourceCount]), [["F1", "Current application submissions", 2], ["F2", "Current application submissions", 2]]);
      const usageAfter = await modelUsage(actor);
      assert.equal(usageAfter.length, usageBefore.length + (method === "ai_selected" ? 2 : 0));
      const replay = await fetch(`${url}&programme=${league.id}`, { headers: { cookie } });
      assert.deepEqual(JSON.parse(await replay.text()).explanation, body.explanation);
      assert.deepEqual(await modelUsage(actor), usageAfter);
    });
  }

  await t.test("mock Responses transport verifies its inputs, refusals and redacted fallbacks", async (subtest) => {
    const localFetch = globalThis.fetch;
    const providerUrl = "https://planner.example.test/responses";
    const reply = (output: unknown) => Response.json({ output_text: JSON.stringify(output), usage: providerUsage });
    let providerResponse = (_signal: AbortSignal) => reply({ highlightIds: ["F2"] });
    const providerDetails = "private-provider-error mock-insights-key";
    let aborted = false;
    const planner = subtest.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      assert.equal(url, providerUrl);
      const signal = init?.signal;
      assert.ok(signal);
      const payload = JSON.parse(String(init?.body));
      assert.equal(payload.model, "test-insight-model");
      assert.doesNotMatch(String(init?.body), new RegExp(`Startup League|${SECRET}|${actor.workspaceId}|${league.id}`));
      return providerResponse(signal);
    });
    const url = await start(subtest, {
      MOCK_AI_PROVIDER: false, OPENAI_API_KEY: "mock-insights-key", AI_DRAFT_BASE_URL: "https://planner.example.test",
      AI_DRAFT_MODEL: "older-unmetered-model",
    });
    const allowed = `${url}&programme=${league.id}`;
    assert.equal((await localFetch(allowed)).status, 401);
    for (const [path, status] of [[`${url}&programme=${foreign.id}`, 404], [`${allowed}&metric=unknown`, 400]] as const) {
      const response = await localFetch(path, { headers: { cookie } });
      assert.equal(response.status, status);
      assert.doesNotMatch(await response.text(), /Foreign Startup League|waiting for requested changes/);
    }
    const empty = await localFetch(url.replace("metric=completion", "metric=records") + `&programme=${league.id}`, { headers: { cookie } });
    assert.equal(empty.status, 200);
    assert.equal(JSON.parse(await empty.text()).explanation.status, "insufficient_evidence");
    assert.equal(planner.mock.callCount(), 0);

    const valid = await localFetch(allowed, { headers: { cookie } });
    assert.equal(valid.status, 200);
    assert.deepEqual(JSON.parse(await valid.text()).explanation, { status: "grounded", method: "ai_selected", highlights: ["F2"] });
    const providerBody = JSON.parse(String(planner.mock.calls[0].arguments[1]?.body));
    assert.deepEqual(JSON.parse(providerBody.input[1].content), [
      { id: "F1", kind: "stale_drafts", confidence: "review_signal", sourceCount: 2 },
      { id: "F2", kind: "changes_requested", confidence: "recorded", sourceCount: 2 },
    ]);
    assert.equal(JSON.parse(await (await localFetch(allowed, { headers: { cookie } })).text()).explanation.method, "ai_selected");
    assert.equal(planner.mock.callCount(), 1);
    const cases: [string, (signal: AbortSignal) => Response][] = [
      ["invalid_output", () => reply({ highlightIds: ["F99"] })],
      ["invalid_output", () => reply({ highlightIds: ["F2"], story: "Invented insight" })],
      ["http_error", () => Response.json({ error: { message: providerDetails } }, { status: 500 })],
      ["http_error", () => Response.json({ error: { message: providerDetails } }, { status: 429 })],
      ["invalid_output", () => Response.json({ output_text: `invalid JSON ${providerDetails}` })],
      ["invalid_output", () => Response.json({ output_text: "" })],
      ["network", () => { throw new TypeError(providerDetails); }],
      ["timeout", (signal) => new Response(new ReadableStream({
        start(controller) {
          // The transport has received headers, so only the selector deadline can cancel the body.
          signal.addEventListener("abort", () => {
            aborted = true;
            controller.error(signal.reason);
          }, { once: true });
        },
      }))],
    ];
    for (const [reason, response] of cases) {
      await application(actor, league.id, "draft", JAN);
      providerResponse = response;
      const callsBefore = planner.mock.callCount();
      const eventsBefore = events.length;
      const fallback = await localFetch(allowed, { headers: { cookie } });
      assert.equal(fallback.status, 200);
      const text = await fallback.text();
      assert.doesNotMatch(text, /F99|Invented insight|private-provider-error|mock-insights-key/);
      assert.deepEqual(JSON.parse(text).explanation, { status: "grounded", method: "recorded_facts", highlights: ["F1", "F2"] });
      assert.equal(planner.mock.callCount(), callsBefore + 1);
      assert.deepEqual(events.slice(eventsBefore), [{ event: "insight_planner.fallback", level: "warn", reason }]);
    }
    assert.equal(aborted, true);
    const callsBefore = planner.mock.callCount();
    const fallbackReplay = await localFetch(allowed, { headers: { cookie } });
    assert.equal(JSON.parse(await fallbackReplay.text()).explanation.method, "recorded_facts");
    assert.equal(planner.mock.callCount(), callsBefore);
  });
});
