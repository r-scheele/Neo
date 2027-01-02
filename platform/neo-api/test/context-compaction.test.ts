import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before, describe } from "node:test";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createUser } from "../src/commerce/commerce";
import { COMMERCE_CONVERSATION_DOMAIN_REGISTRATION } from "../src/commerce/commerce-conversation-domain";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { compactFrozenContext, ContextCompactionError, MAX_CONTEXT_HISTORY } from "../src/shared/context/compaction";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";

const NOW = "2026-12-17T12:00:00.000Z";
const PRIVATE = "Ada Okafor at 3 Palm Close, +2348031234567, ada@example.test, OTP 112233";
const FUTURE = "2099-12-17T12:00:00.000Z";
const { consolidate: consolidateConversationContext, replay: replayConversationContext } =
  COMMERCE_CONVERSATION_DOMAIN_REGISTRATION.capabilities.context.contract.compaction;

test("empty and multibyte contexts honor exact byte and token boundaries independently", () => {
  const input = { budget: { maxBytes: 4096, maxTokens: 4096 }, required: [], history: [], olderHistoryOmitted: false };
  const empty = compactFrozenContext(input);
  assert.deepEqual(empty.summary.entries, []);
  assert.equal(empty.metrics.summaryBytes, Buffer.byteLength(JSON.stringify(empty.summary)));
  const required = [{ source: "session", sourceId: randomUUID(), kind: "constraint", code: "₦" }] as const;
  const history = [{ source: "message", sourceId: randomUUID(), kind: "history", code: "inbound" }] as const;
  const captured = { ...input, required: [...required], history: [...history] };
  const full = compactFrozenContext(captured);
  const size = Buffer.byteLength(JSON.stringify(full.summary));
  assert.equal(full.metrics.tokenUpperBound, size);

  for (const field of ["maxBytes", "maxTokens"] as const) {
    assert.deepEqual(compactFrozenContext({ ...captured, budget: { ...input.budget, [field]: size } }), full);
    const tighter = compactFrozenContext({ ...captured, budget: { ...input.budget, [field]: size - 1 } });
    assert.deepEqual(tighter.summary.entries, required);
    assert.equal(tighter.decisions.at(-1)?.reason, "budget");
  }
  assert.throws(() => compactFrozenContext({ ...input, budget: { maxBytes: 1, maxTokens: 1 } }), expects("required_overflow"));
  assert.throws(() => compactFrozenContext({ ...input, budget: { maxBytes: -1, maxTokens: 10 } }), expects("invalid_input"));
});

describe("PostgreSQL context compaction", () => {
  let db: AppDatabase;
  before(async () => {
    db = openTestDatabase();
    await runMigrations(db);
  });
  after(async () => { await db?.close(); });

  test("PostgreSQL compaction preserves required evidence, redacts private fields and replays once after source changes", async (t) => {

    const owner = await workspaceOwner(db, "+2348017400001", "Compaction Workspace");
    const scope = await conversation(db, owner, MAX_CONTEXT_HISTORY + 15);
    const sourceRows = await sourceEvidence(db, scope);
    const planner = t.mock.method(mockConversationPlanner, "plan");
    await mockConversationPlanner.plan({ body: PRIVATE, messageType: "text" });
    const budget = { maxBytes: 2_600, maxTokens: 2_500 };
    const [first, retry] = await Promise.all([
      consolidateConversationContext(db, scope, budget),
      consolidateConversationContext(db, scope, budget),
    ]);
    assert.deepEqual(retry, first);
    assert.equal(planner.mock.callCount(), 1);
    assert.equal(first.metrics.providerCalls, 0);
    assert.equal(first.metrics.providerCostUsd, 0);
    assert.equal(first.olderHistoryOmitted, true);
    assert.ok(first.metrics.droppedWithinWindow > 0);
    assert.equal(first.decisions.filter(({ kind }) => kind === "history").length, MAX_CONTEXT_HISTORY);
    assert.equal(first.summary.entries.find(({ kind }) => kind === "history")?.sourceId, scope.throughMessageId);
    assert.equal(first.metrics.summaryBytes, Buffer.byteLength(JSON.stringify(first.summary)));
    assert.ok(first.metrics.summaryBytes <= budget.maxTokens);
    assert.ok(first.summary.entries.some(({ kind, code, value }) => kind === "constraint" && code === "maximumPriceNaira" && value === 12_000));
    for (const [sourceId, kind] of sourceRows.required) {
      assert.ok(first.summary.entries.some((entry) => entry.sourceId === sourceId && entry.kind === kind), kind);
    }
    assert.ok(first.summary.entries.some(({ sourceId, kind }) => sourceId === sourceRows.goal && kind === "blocker"));
    assert.ok(!first.decisions.some(({ sourceId }) => sourceId === sourceRows.expiredConfirmation));

    const rows = await db.query<{ snapshot_json: string; result_json: string }>("SELECT snapshot_json, result_json FROM neo_context_compactions");
    assert.equal(rows.length, 1);
    for (const secret of ["Ada Okafor", "Palm Close", "+2348031234567", "ada@example.test", "112233"]) {
      assert.ok(!JSON.stringify(rows).includes(secret));
    }
    assert.equal((await db.queryOne<{ body: string }>("SELECT body FROM message_events WHERE id = $1", [scope.throughMessageId]))?.body, PRIVATE);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM conversation_goals WHERE id = $1", [sourceRows.goal]))?.status, "suspended");

    await db.execute("UPDATE conversation_goals SET status = 'completed' WHERE id = $1", [sourceRows.goal]);
    await db.execute("UPDATE message_events SET body = 'changed source' WHERE id = $1", [scope.throughMessageId]);
    const writes = t.mock.method(db, "execute", () => assert.fail("Replay attempted a write"));
    assert.deepEqual(await replayConversationContext(db, scope), first);
    assert.equal(planner.mock.callCount(), 1);
    writes.mock.restore();
    await assert.rejects(() => consolidateConversationContext(db, scope, { ...budget, maxBytes: 3_000 }), expects("conflict"));

    await assert.rejects(() => db.execute("UPDATE neo_context_compactions SET result_json = '{}'"), /immutable/);
    await db.execute("DELETE FROM chat_sessions WHERE id = $1", [scope.chatSessionId]);
    assert.deepEqual(await db.query("SELECT * FROM neo_context_compactions"), []);
  });

  test("workspace permission and session ownership fail closed and a failed write leaves the source and prior journal intact", async () => {
    const owner = await workspaceOwner(db, "+2348017400002", "First Workspace");
    const other = await workspaceOwner(db, "+2348017400003", "Second Workspace");
    const scope = await conversation(db, owner, 1);
    const otherChat = await conversation(db, other, 1);
    const otherOwnerChat = await conversation(db, { ...owner, actorUserId: other.actorUserId }, 1);
    assert.equal(await replayConversationContext(db, scope), undefined);
    await assert.rejects(() => consolidateConversationContext(db, { ...scope, actorUserId: other.actorUserId }), { code: "forbidden" });
    await assert.rejects(() => consolidateConversationContext(db, { ...scope, throughMessageId: otherChat.throughMessageId }), expects("missing_source"));
    await assert.rejects(() => replayConversationContext(db, { ...scope, ...otherChat, ...owner }), expects("missing_source"));
    await assert.rejects(() => consolidateConversationContext(db, { ...otherOwnerChat, ...owner }), expects("missing_source"));

    await assert.rejects(() => consolidateConversationContext(db, scope, { maxBytes: 64, maxTokens: 64 }), expects("required_overflow"));
    assert.equal(await replayConversationContext(db, scope), undefined);
    const prior = await consolidateConversationContext(db, scope);
    const next = await appendMessage(db, scope.chatSessionId, "2026-12-18T12:00:00.000Z");
    await db.execute(`CREATE TRIGGER test_context_insert_failure BEFORE INSERT ON neo_context_compactions
      FOR EACH ROW EXECUTE FUNCTION reject_platform_execution_record_update()`);
    await assert.rejects(() => consolidateConversationContext(db, { ...scope, throughMessageId: next }), /immutable/);
    assert.equal(await replayConversationContext(db, { ...scope, throughMessageId: next }), undefined);
    assert.deepEqual(await replayConversationContext(db, scope), prior);
    assert.equal((await db.queryOne<{ body: string }>("SELECT body FROM message_events WHERE id = $1", [next]))?.body, PRIVATE);
  });
});

function expects(code: string) {
  return (error: unknown) => error instanceof ContextCompactionError && error.code === code;
}

async function workspaceOwner(db: AppDatabase, phoneNumber: string, name: string) {
  const user = await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name, environment: "test", now: NOW });
  return { workspaceId: workspace.id, actorUserId: user.id, phoneNumber };
}

async function conversation(db: AppDatabase, owner: Awaited<ReturnType<typeof workspaceOwner>>, messageCount: number) {
  const chatSessionId = randomUUID();
  await db.execute(`INSERT INTO chat_sessions
    (id, tenant_id, channel, user_id, phone_number, role_context, state, metadata_json, started_at, last_message_at)
    VALUES ($1, $2, 'whatsapp', $3, $4, 'buyer', 'identified', $5, $6, $6)`,
  [chatSessionId, owner.workspaceId, owner.actorUserId, owner.phoneNumber, JSON.stringify({
    commerceState: { buyer: { maximumPriceNaira: 12_000, location: PRIVATE }, unresolvedQuestions: [PRIVATE] },
  }), NOW]);
  if (messageCount > 1) {
    await db.execute(`INSERT INTO message_events
      (id, chat_session_id, provider, provider_message_id, direction, message_type, body, created_at)
      SELECT gen_random_uuid()::text, $1, 'mock', gen_random_uuid()::text, 'inbound', 'text', $2, $3
      FROM generate_series(1, $4)`, [chatSessionId, PRIVATE, "2026-12-16T12:00:00.000Z", messageCount - 1]);
  }
  const throughMessageId = await appendMessage(db, chatSessionId, NOW);
  return { ...owner, chatSessionId, throughMessageId };
}

async function appendMessage(db: AppDatabase, session: string, now: string) {
  const id = randomUUID();
  await db.execute(`INSERT INTO message_events
    (id, chat_session_id, provider, provider_message_id, direction, message_type, body, created_at)
    VALUES ($1, $2, 'mock', $1, 'inbound', 'text', $3, $4)`, [id, session, PRIVATE, now]);
  return id;
}

async function sourceEvidence(db: AppDatabase, scope: Awaited<ReturnType<typeof conversation>>) {
  const goal = randomUUID();
  const shadowGoal = randomUUID();
  const constraint = randomUUID();
  const confirmation = randomUUID();
  const expiredConfirmation = randomUUID();
  const reference = randomUUID();
  const { workspaceId, chatSessionId, actorUserId, throughMessageId } = scope;
  await db.execute(`INSERT INTO conversation_goals (id, tenant_id, chat_session_id, actor_user_id, goal_type,
    status, checkpoint, required_tools_json, completed_tools_json, blocker, context_json, last_message_event_id, created_at, updated_at)
    VALUES ($1,$2,$3,$4,'search_products','suspended','blocked','[]','[]',$5,'{}',$6,$7,$7)`,
  [goal, workspaceId, chatSessionId, actorUserId, PRIVATE, throughMessageId, NOW]);
  await db.execute(`INSERT INTO conversation_shadow_goals (id, chat_session_id, actor_user_id, goal_type, status, schema_version,
    checkpoint, blocker, resume_policy, source_message_event_id, last_message_event_id, created_at, updated_at)
    VALUES ($1,$2,$3,'buyer_product_discovery','active','v1','blocked',$4,'manual_resume',$5,$5,$6,$6)`,
  [shadowGoal, chatSessionId, actorUserId, PRIVATE, throughMessageId, NOW]);
  await db.execute(`INSERT INTO conversation_goal_constraints (id, shadow_goal_id, chat_session_id, constraint_kind, normalized_value_json,
    provenance, lifecycle, persistence_scope, schema_version, source_message_event_id, last_observed_message_event_id, created_at, updated_at)
    VALUES ($1,$2,$3,'location',$4,'explicit_user','active','current_goal','v1',$5,$5,$6,$6)`,
  [constraint, shadowGoal, chatSessionId, JSON.stringify(PRIVATE), throughMessageId, NOW]);
  await db.execute(`INSERT INTO conversation_references (id, shadow_goal_id, chat_session_id, source_message_event_id,
    reference_type, target_type, target_id, label, status, schema_version, created_at, updated_at)
    VALUES ($1,$2,$3,$4,'active_goal','goal',$2,$5,'active','v1',$6,$6)`,
  [reference, shadowGoal, chatSessionId, throughMessageId, PRIVATE, NOW]);
  for (const [id, expires, action] of [[confirmation, FUTURE, "checkout"], [expiredConfirmation, NOW, "payment"]]) {
    await db.execute(`INSERT INTO platform_pending_confirmations (id, tenant_id, domain, action_type, action_contract_version,
      payload_schema_version, actor_id, subject_type, subject_id, session_id, canonical_payload_json, payload_digest,
      displayed_summary, status, expires_at, idempotency_key, created_at, updated_at)
      VALUES ($1,$2,'commerce',$3,'v1','v1',$4,'cart',$1,$5,$6,'digest',$7,'awaiting_confirmation',$8,$1,$9,$9)`,
    [id, workspaceId, action, actorUserId, chatSessionId, JSON.stringify(PRIVATE), PRIVATE, expires, NOW]);
  }
  return { goal, expiredConfirmation, required: [
    [goal, "goal"], [shadowGoal, "goal"], [constraint, "constraint"], [reference, "evidence"], [confirmation, "confirmation"],
  ] as const };
}
