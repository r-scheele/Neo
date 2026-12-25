import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";

import { createUser } from "../src/commerce/commerce";
import { parseNeoModelBudget, runNeoModelBudget } from "../src/neo-core/model-budget";
import { createNeoWorkspaceBilling } from "../src/neo-core/workspace-billing";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { confirmTestBillingChange } from "./helpers/neo-billing";

const schema = `test_model_budget_${randomUUID().replaceAll("-", "")}`;
const databaseUrl = testPostgresDatabaseUrl();
const db = openDatabase(databaseUrl, { schema });
let peer: ReturnType<typeof openDatabase>;
const clock = () => new Date("2031-01-01T01:00:00.000Z");
const fixture = {
  version: "neo-model-budget-v1", softPercent: 90,
  turn: { tokens: 120, costNanos: 200 }, goal: { tokens: 120, costNanos: 300 },
  primary: { model: "mock-primary", maximumInputTokens: 100, maximumOutputTokens: 60, inputNanosPerToken: 1, outputNanosPerToken: 2 },
  fallback: { model: "mock-cheap", maximumInputTokens: 100, maximumOutputTokens: 20, inputNanosPerToken: 1, outputNanosPerToken: 1,
    cachedInputNanosPerToken: 0 },
};
type Owner = { workspaceId: string; actorUserId: string };
function request(actor: Owner, goalRef: string, turnRef: string) {
  return {
    ...actor, goalRef, turnRef, clock, secret: "test-correlation-signing-key",
    operation: "application_creation", inputTokens: 40, promptVersion: "fixture-prompt-v1",
    schemaVersion: "fixture-schema-v1", toolRegistryVersion: "fixture-tools-v1",
    policy: parseNeoModelBudget(JSON.stringify(fixture)), deterministic: () => undefined as string | undefined,
  };
}

let first: Owner;
let second: Owner;
let limited: Owner;
let runWithoutPlan: Owner;
let racing: Owner;
before(async () => {
  await runMigrations(db);
  peer = openDatabase(databaseUrl, { schema, dropSchemaOnClose: false });
  await db.execute(`INSERT INTO neo_billing_plan_versions (id, plan_key, version, display_name, limits)
    VALUES ('mock-v1','mock',1,'Mock', '{"ai_units":1000}'), ('limited-v1','limited',1,'Limited', '{"ai_units":80}')`);
  let sequence = 0;
  async function workspace(planVersionId?: string): Promise<Owner> {
    const user = await createUser(db, { phoneNumber: `+234801750000${++sequence}`, name: "Budget owner", roles: ["merchant_owner"] });
    const ws = await createNeoWorkspace(db, { actorUserId: user.id, name: "Budget workspace", environment: "test" });
    const actor = { workspaceId: ws.id, actorUserId: user.id };
    if (planVersionId) {
      await confirmTestBillingChange(createNeoWorkspaceBilling(db, { clock }), { ...actor, operationId: "activate", transition: {
        kind: "activate", planVersionId,
        period: { startsAt: "2031-01-01T00:00:00.000Z", endsAt: "2031-02-01T00:00:00.000Z" },
      } });
    }
    return actor;
  }
  first = await workspace("mock-v1");
  second = await workspace("mock-v1");
  limited = await workspace("limited-v1");
  runWithoutPlan = await workspace();
  racing = await workspace("mock-v1");
});
after(async () => {
  try { await peer?.close(); } finally { await db.close(); }
});

test("goal exhaustion uses a cheaper model, then deterministic fallback, with settled integer usage", async () => {
  const models: string[] = [];
  const base = request(first, "creation-goal", "setup");
  const initial = await runNeoModelBudget(db, { ...base, async call(model) {
    models.push(model.model);
    return { value: "first draft", usage: { inputTokens: 35, outputTokens: 25, totalTokens: 60 } };
  } });
  assert.deepEqual(initial, { kind: "model", value: "first draft" });
  const turnRef = "next turn: private@example.invalid";
  const next = await runNeoModelBudget(db, { ...base, turnRef, async call(model) {
    models.push(model.model);
    return { value: "second draft", usage: { inputTokens: 35, cachedInputTokens: 15, outputTokens: 10 } };
  } });
  assert.deepEqual(next, { kind: "model", value: "second draft" });
  assert.deepEqual(models, ["mock-primary", "mock-cheap"]);
  const exhausted = await runNeoModelBudget(db, { ...base, turnRef: "third turn",
    deterministic: (phase) => phase === "fallback" ? "Ask for details" : undefined,
    call: async () => assert.fail("Exhausted goal made a model call"),
  });
  assert.deepEqual(exhausted, { kind: "deterministic", value: "Ask for details" });
  assert.deepEqual(await runNeoModelBudget(db, { ...base, turnRef: "fourth turn",
    call: async () => assert.fail("Exhausted goal made a model call"),
  }), { kind: "budget_unavailable" });

  assert.deepEqual(await runNeoModelBudget(db, { ...base, turnRef, call: async () => assert.fail("Replay called the provider") }), { kind: "replay" });
  assert.deepEqual(await db.queryOne(`SELECT SUM(delta)::bigint AS units, SUM(model_cost_delta_nanos)::bigint AS cost, COUNT(*)::int AS events
    FROM neo_billing_usage_events WHERE workspace_id = $1 AND metric = 'ai_units'`, [first.workspaceId]), { units: 105, cost: 115, events: 4 });
  const audit = await db.query<{ metadata_json: string; correlation_id: string; subject_id: string }>(
    `SELECT metadata_json, correlation_id, subject_id FROM neo_workspace_audit_events
     WHERE workspace_id = $1 AND action = 'neo.model_budget.decision'`, [first.workspaceId],
  );
  assert.ok(!JSON.stringify(audit).includes("private@example.invalid"));
  assert.deepEqual(await db.queryOne(`SELECT quantity,state FROM neo_cost_events
    WHERE workspace_id=$1 AND model='mock-cheap' AND category='cached_input'`, [first.workspaceId]),
  { quantity: "15.000000000000000000", state: "missing" });
  const fallback = audit.find(({ metadata_json }) => {
    const row = JSON.parse(metadata_json);
    return row.model === "mock-cheap" && row.decision === "actual";
  })!;
  assert.match(fallback.subject_id, /^[0-9a-f]{64}$/);
  assert.match(fallback.correlation_id, /^[0-9a-f]{64}$/);
  assert.equal(JSON.parse(fallback.metadata_json).settledUnits, 45);
  assert.equal(JSON.parse(fallback.metadata_json).settledCostNanos, 30);
  assert.ok(audit.some((row) => row.correlation_id === fallback.correlation_id
    && JSON.parse(row.metadata_json).decision === "scope_limit"));
});

test("concurrent turns cannot share the same remaining goal capacity and an in-flight replay cannot call", { timeout: 10_000 }, async () => {
  const base = request(second, "concurrent-goal", "first");
  let signal!: () => void;
  let resolve!: () => void;
  const connected = new Promise<void>((ready) => { signal = ready; });
  const finish = new Promise<void>((ready) => { resolve = ready; });
  const pending = runNeoModelBudget(db, { ...base, async call(model) {
    assert.equal(model.model, fixture.primary.model);
    signal();
    await finish;
    return { value: "draft", usage: { inputTokens: 30, outputTokens: 10 } };
  } });
  try {
    await Promise.race([connected, pending.then(() => assert.fail("Provider was not held open"))]);
    assert.deepEqual(await runNeoModelBudget(peer, { ...base,
      call: async () => assert.fail("In-flight replay called the provider"),
    }), { kind: "replay" });
    assert.deepEqual(await runNeoModelBudget(peer, { ...base, turnRef: "second",
      call: async () => assert.fail("Concurrent turn spent a pending reservation"),
    }), { kind: "budget_unavailable" });
  } finally {
    resolve();
    assert.deepEqual(await pending, { kind: "model", value: "draft" });
  }
  assert.deepEqual(await runNeoModelBudget(peer, { ...base, turnRef: "second", async call(model) {
    assert.equal(model.model, fixture.fallback.model);
    return { value: "now fits", usage: { inputTokens: 30, outputTokens: 10 } };
  } }), { kind: "model", value: "now fits" });
});

test("simultaneous reservations across connections never overspend one goal", { timeout: 20_000 }, async () => {
  // The goal fits one primary reservation (40 input + 60 output tokens) and there is no fallback,
  // so every turn that loses the race must be refused before calling the provider.
  const policy = parseNeoModelBudget(JSON.stringify({ ...fixture, softPercent: 100, fallback: undefined,
    turn: { tokens: 1000, costNanos: 100_000 }, goal: { tokens: 150, costNanos: 100_000 } }));
  const peers = [openDatabase(databaseUrl, { schema, dropSchemaOnClose: false }), openDatabase(databaseUrl, { schema, dropSchemaOnClose: false })];
  try {
    const connections = [db, peer, ...peers];
    let calls = 0;
    const call = async () => {
      calls++;
      await new Promise((ready) => setTimeout(ready, 50));
      return { value: "draft", usage: { inputTokens: 40, outputTokens: 60 } };
    };
    const distinct = await Promise.all(Array.from({ length: 12 }, (_, index) => runNeoModelBudget(connections[index % connections.length]!, {
      ...request(racing, "racing-goal", `turn-${index}`), policy, call,
    })));
    assert.equal(calls, 1);
    assert.deepEqual(distinct.map(({ kind }) => kind).sort(), ["budget_unavailable", ...Array(10).fill("budget_unavailable"), "model"].sort());
    const spent = await db.queryOne<{ units: number }>(`SELECT COALESCE(SUM(delta), 0)::bigint AS units FROM neo_billing_usage_events
      WHERE workspace_id = $1 AND model_goal_key IS NOT NULL`, [racing.workspaceId]);
    assert.equal(spent!.units, 100);
    calls = 0;
    const same = await Promise.all(Array.from({ length: 12 }, (_, index) => runNeoModelBudget(connections[index % connections.length]!, {
      ...request(racing, "racing-same-goal", "same turn"), policy, call,
    })));
    assert.equal(calls, 1);
    assert.equal(same.filter(({ kind }) => kind === "replay").length, 11);
  } finally {
    for (const connection of peers) await connection.close();
  }
});

test("the turn limit applies across operations, including when a provider fails with unknown spend", async () => {
  const base = request(second, "provider-failure", "same turn");
  let calls = 0;
  assert.deepEqual(await runNeoModelBudget(db, { ...base, async call() {
    calls++;
    throw new Error("provider response included private@example.invalid");
  } }), { kind: "budget_unavailable" });
  assert.deepEqual(await runNeoModelBudget(peer, { ...base, call: async () => assert.fail("Retried failed provider") }), { kind: "replay" });
  assert.deepEqual(await runNeoModelBudget(peer, {
    ...base, operation: "another_operation", policy: { ...base.policy!, goal: { tokens: 500, costNanos: 500 } },
    call: async () => assert.fail("Second operation bypassed the turn ceiling"),
  }), { kind: "budget_unavailable" });
  assert.equal(calls, 1);
  const row = await db.queryOne<{ metadata_json: string }>(`SELECT metadata_json FROM neo_workspace_audit_events
    WHERE workspace_id = $1 AND action = 'neo.model_budget.decision' AND metadata_json LIKE '%"provider_failed"%'`, [second.workspaceId]);
  assert.ok(row);
  assert.ok(!row.metadata_json.includes("private@example.invalid"));
  assert.equal(JSON.parse(row.metadata_json).usageKnown, false);
  assert.equal(JSON.parse(row.metadata_json).settledUnits, 100);
});

test("workspace entitlements, cost limits, and permissions fail closed", async () => {
  const call = async () => assert.fail("Denied operation called the provider");
  await assert.rejects(db.transaction(() => runNeoModelBudget(db, { ...request(second, "nested", "turn"), call })),
    /committed transaction/);
  const base = request(limited, "creation-goal", "setup");
  await assert.rejects(runNeoModelBudget(db, { ...base, actorUserId: first.actorUserId, call }), { code: "forbidden" });
  assert.deepEqual(await runNeoModelBudget(db, { ...base, async call(model) {
    assert.equal(model.model, fixture.fallback.model);
    return { value: "limited plan", usage: { inputTokens: 40, outputTokens: 20 } };
  } }), { kind: "model", value: "limited plan" });
  assert.deepEqual(await runNeoModelBudget(peer, { ...base, goalRef: "fresh goal", call }), { kind: "plan_limit" });
  assert.deepEqual(await runNeoModelBudget(db, { ...request(runWithoutPlan, "no plan", "turn"), call }), { kind: "budget_unavailable" });
  const cost = request(second, "cost goal", "cost turn");
  assert.deepEqual(await runNeoModelBudget(db, { ...cost, call,
    policy: { ...cost.policy!, goal: { tokens: 1000, costNanos: 59 } },
  }), { kind: "budget_unavailable" });
  assert.equal(parseNeoModelBudget(JSON.stringify({ ...fixture, softPercent: -1 })), undefined);
  assert.equal(parseNeoModelBudget(JSON.stringify({ ...fixture, primary: { ...fixture.primary, inputNanosPerToken: 0.1 } })), undefined);
});

test("a provider usage overrun is recorded and its result is refused", async () => {
  const base = request(second, "overrun", "turn");
  assert.deepEqual(await runNeoModelBudget(db, { ...base, async call() {
    return { value: "must not be used", usage: { inputTokens: 41, outputTokens: 20 } };
  } }), { kind: "budget_unavailable" });
  const row = await db.queryOne<{ metadata_json: string }>(`SELECT metadata_json FROM neo_workspace_audit_events
    WHERE workspace_id = $1 AND action = 'neo.model_budget.decision' AND metadata_json LIKE '%"provider_overrun"%'`, [second.workspaceId]);
  assert.ok(row);
  assert.equal(JSON.parse(row.metadata_json).settledUnits, 61);
});
