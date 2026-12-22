import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createNeoTask, getNeoTask, getNeoTaskHistory, transitionNeoTask, type NeoTaskActor } from "../src/neo-core/tasks";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { applyPrivacyLegalHold, createPrivacyDeletionRequest, releasePrivacyLegalHold, reviewPrivacyRequest } from "../src/shared/privacy";

const now = "2026-12-22T09:00:00.000Z";
const deadlineAt = "2026-12-22T12:00:00.000Z";
const leaf = { purpose: "Synthetic form reminder", definition: { version: 1, completion: { kind: "verified_fact" } } } as const;
const parent = { purpose: "Synthetic shops", definition: { version: 1, completion: { kind: "settled_children", minSuccessful: 1 } } } as const;
const owner = participant("+2348019600001");
const other = participant("+2348019600002");

function participant(phone: string, domain: "commerce" | "homes" = "commerce") {
  const context = canonicalEntryFromVerifiedRoute({ routeId: `test-${domain}`, tenantId: domain === "commerce" ? "neo" : "neo-homes", domain }, phone)!;
  return { kind: "participant" as const, context };
}

async function withDb(action: (db: AppDatabase, schema: string) => Promise<void>) {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    await action(db, schema);
  } finally {
    await db.close();
  }
}

function change(
  db: AppDatabase, task: { id: string; version: number }, action: Parameters<typeof transitionNeoTask>[2]["action"],
  requestId: string = randomUUID(), at = now, actor: NeoTaskActor = owner,
) {
  return transitionNeoTask(db, actor, { taskId: task.id, expectedVersion: task.version, requestId, action }, at);
}

test("verified owners create once and graph links stay inside their owner and sibling scope", async () => {
  await withDb(async (db, schema) => {
    const peer = openDatabase(testPostgresDatabaseUrl(), { schema });
    try {
      const request = { ...parent, requestId: "owned-root" };
      const [first, duplicate] = await Promise.all([createNeoTask(db, owner, request, now), createNeoTask(peer, owner, request, now)]);
      assert.deepEqual(first, duplicate);
      assert.equal((await getNeoTask(db, participant(owner.context.phoneNumber, "homes"), first.id)).id, first.id);
      await assert.rejects(getNeoTask(db, other, first.id), { code: "not_found" });
      await assert.rejects(getNeoTask(db, { kind: "participant", context: { ...owner.context } }, first.id), { code: "forbidden" });
      await assert.rejects(createNeoTask(db, owner, { ...request, purpose: "Different synthetic request" }, now), { code: "conflict" });
      await assert.rejects(createNeoTask(db, other, { ...leaf, requestId: "foreign-child", parentId: first.id }, now), { code: "invalid" });

      const canonical = (await resolveCanonicalParticipant(db, owner.context))!;
      await db.execute(
        `INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, state, started_at, last_message_at)
         VALUES ('synthetic-chat', 'whatsapp', $1, $2, 'buyer', 'active', $3, $3)`,
        [canonical.userId, canonical.canonicalPhone, now],
      );
      await db.execute(
        `INSERT INTO message_events (id, chat_session_id, provider, direction, provider_message_id, message_type, created_at)
         VALUES ('synthetic-message', 'synthetic-chat', 'test', 'inbound', 'synthetic-provider-message', 'text', $1)`, [now],
      );
      await db.execute(
        `INSERT INTO conversation_goals (id, chat_session_id, actor_user_id, goal_type, status, checkpoint,
           required_tools_json, completed_tools_json, context_json, last_message_event_id, created_at, updated_at)
         VALUES ('synthetic-goal', 'synthetic-chat', $1, 'select_product', 'pending', 'synthetic',
           '[]', '[]', '{}', 'synthetic-message', $2, $2)`, [canonical.userId, now],
      );
      const linked = await createNeoTask(db, owner, { ...leaf, requestId: "goal-link", goalId: "synthetic-goal" }, now);
      await assert.rejects(createNeoTask(db, other, { ...leaf, requestId: "goal-link", goalId: "synthetic-goal" }, now), { code: "invalid" });
      await db.execute("DELETE FROM chat_sessions WHERE id = 'synthetic-chat'");
      assert.equal((await getNeoTask(db, owner, linked.id)).goalId, null);
      assert.equal((await getNeoTask(db, owner, linked.id)).version, linked.version);

      const child = await createNeoTask(db, owner, { ...leaf, requestId: "first-child", parentId: first.id }, now);
      const dependent = await createNeoTask(db, owner, { ...leaf, requestId: "dependent", parentId: first.id, prerequisites: [child.id] }, now);
      await assert.rejects(db.execute(
        `INSERT INTO neo_task_dependencies (owner_key, parent_id, task_id, prerequisite_id)
         SELECT owner_key, parent_id, id, $2 FROM neo_tasks WHERE id = $1`, [child.id, dependent.id],
      ), { code: "23514" });
      const secondRoot = await createNeoTask(db, owner, { ...parent, requestId: "second-root" }, now);
      await assert.rejects(createNeoTask(db, owner, {
        ...leaf, requestId: "wrong-sibling", parentId: secondRoot.id, prerequisites: [child.id],
      }, now), { code: "invalid" });
      await change(db, first, { operation: "start" });
      await assert.rejects(change(db, dependent, { operation: "start" }), { code: "invalid" });
      const running = await change(db, child, { operation: "start" });
      await change(db, running, { operation: "complete", evidenceRef: "synthetic:check-1" });
      assert.equal((await change(db, dependent, { operation: "start" })).state, "running");
    } finally {
      await peer.close();
    }
  });
});

test("business tasks use the workspace owner and current workspace access", async () => {
  await withDb(async (db) => {
    const lead = await createUser(db, { phoneNumber: "+2348019600003", roles: ["merchant_owner"] });
    const outsider = await createUser(db, { phoneNumber: "+2348019600004", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: lead.id, name: "Synthetic Workspace", environment: "test" });
    const another = await createNeoWorkspace(db, { actorUserId: lead.id, name: "Synthetic Other Workspace", environment: "test" });
    const actor = { kind: "workspace" as const, workspaceId: workspace.id, actorUserId: lead.id };
    const task = await createNeoTask(db, actor, { ...parent, purpose: "synthetic.shop-check", requestId: "workspace-task" }, now);
    await assert.rejects(getNeoTask(db, { ...actor, actorUserId: outsider.id }, task.id), { code: "forbidden" });
    await assert.rejects(getNeoTask(db, { ...actor, workspaceId: another.id }, task.id), { code: "not_found" });
    await assert.rejects(getNeoTask(db, participant(lead.phoneNumber), task.id), { code: "not_found" });
    await db.execute("UPDATE users SET identity_state = 'erased' WHERE id = $1", [lead.id]);
    await assert.rejects(getNeoTask(db, actor, task.id), { code: "forbidden" });
    assert.ok(await db.queryOne("SELECT id FROM neo_tasks WHERE id = $1 AND workspace_id = $2 AND participant_id IS NULL", [task.id, workspace.id]));
  });
});

test("history is atomic, stale races lose, and terminal stops cascade without reopening", async () => {
  await withDb(async (db, schema) => {
    const root = await createNeoTask(db, owner, { ...parent, deadlineAt, requestId: "root" }, now);
    const child = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "child" }, now);
    const running = await change(db, root, { operation: "start" });
    const childRunning = await change(db, child, { operation: "start" });
    const waiting = await change(db, childRunning, { operation: "wait", reason: "vendor" });
    const oldAncestors = (await getNeoTask(db, owner, child.id)).ancestorRevisions;
    const paused = await change(db, running, { operation: "pause" }, "pause-root");
    assert.deepEqual(await change(db, running, { operation: "pause" }, "pause-root"), paused);
    await assert.rejects(change(db, waiting, { operation: "continue" }), { code: "invalid" });

    const peer = openDatabase(testPostgresDatabaseUrl(), { schema });
    try {
      const edit = { operation: "edit" as const, details: { ...parent, purpose: "Synthetic revised shops", deadlineAt } };
      const results = await Promise.allSettled([change(db, paused, edit, "edit-one"), change(peer, paused, edit, "edit-two")]);
      const [success] = results.filter((result) => result.status === "fulfilled");
      const [failure] = results.filter((result) => result.status === "rejected");
      assert.ok(success && failure);
      assert.equal(failure.reason.code, "stale");
      assert.equal(success.value.state, "paused");
      const resumed = await change(db, success.value, { operation: "resume" });
      await assert.rejects(transitionNeoTask(db, owner, {
        taskId: child.id, expectedVersion: waiting.version, expectedAncestors: oldAncestors,
        requestId: "stale-child-wake", action: { operation: "continue" },
      }, now), { code: "stale" });
      await assert.rejects(change(db, resumed, { operation: "expire" }), { code: "invalid" });
      await assert.rejects(change(db, resumed, { operation: "pause" }, "at-deadline", deadlineAt), { code: "invalid" });
      const expired = await change(db, resumed, { operation: "expire" }, "expire", deadlineAt);
      assert.equal(expired.state, "expired");
      const expiredChild = await getNeoTask(db, owner, child.id);
      assert.equal(expiredChild.state, "expired");
      await assert.rejects(change(db, expiredChild, { operation: "resume" }, randomUUID(), deadlineAt), { code: "invalid" });
      assert.deepEqual((await getNeoTaskHistory(db, owner, root.id)).map((event) => event.operation),
        ["expire", "resume", "edit", "pause", "start", "create"]);
      await assert.rejects(db.execute("UPDATE neo_task_events SET operation = 'altered' WHERE task_id = $1", [root.id]), { code: "23514" });
      await assert.rejects(db.execute("UPDATE neo_tasks SET state_version = state_version + 2 WHERE id = $1", [child.id]), { code: "23514" });
    } finally {
      await peer.close();
    }
  });
});

test("independent waits preserve partial results and parent completion uses persisted evidence", async () => {
  await withDb(async (db) => {
    const root = await createNeoTask(db, owner, { ...parent, requestId: "collection" }, now);
    const first = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "vendor-a" }, now);
    const second = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "vendor-b" }, now);
    const running = await change(db, root, { operation: "start" });
    const firstWait = await change(db, await change(db, first, { operation: "start" }), { operation: "wait", reason: "vendor" });
    const secondWait = await change(db, await change(db, second, { operation: "start" }), { operation: "wait", reason: "vendor" });
    const firstReply = await change(db, firstWait, { operation: "continue" });
    await assert.rejects(change(db, firstReply, { operation: "complete" }), { code: "invalid" });
    await change(db, firstReply, { operation: "complete", evidenceRef: "synthetic:quote" });
    await assert.rejects(change(db, running, { operation: "complete" }), { code: "invalid" });
    assert.deepEqual((await getNeoTask(db, owner, second.id)).version, secondWait.version);
    await change(db, secondWait, { operation: "cancel" });
    assert.equal((await change(db, running, { operation: "complete" })).state, "completed");
    assert.equal((await getNeoTask(db, owner, first.id)).evidenceRef, "synthetic:quote");
  });
});

test("privacy erasure stops personal tasks before examining holds and deletes owned history", async () => {
  await withDb(async (db) => {
    const admin = await createUser(db, { phoneNumber: "+2348019600005", roles: ["ops_admin"] });
    const actor = { actorType: "admin" as const, actorId: admin.id };
    const canonical = (await resolveCanonicalParticipant(db, owner.context))!;
    const task = await createNeoTask(db, owner, { ...parent, requestId: "to-erase" }, now);
    const child = await createNeoTask(db, owner, { ...leaf, parentId: task.id, requestId: "to-erase-child" }, now);
    const running = await change(db, task, { operation: "start" });
    await change(db, child, { operation: "start" });
    const unrelated = await createNeoTask(db, other, { ...leaf, requestId: "unrelated" }, now);
    const otherCanonical = (await resolveCanonicalParticipant(db, other.context))!;
    const { request } = await createPrivacyDeletionRequest(db, { userId: canonical.userId, phoneNumber: canonical.canonicalPhone });
    const hold = await applyPrivacyLegalHold(db, {
      requestId: request.id, category: "conversation_records", scopeReference: `neo-tasks:${canonical.userId}`,
      legalBasis: "Synthetic legal obligation", notes: "Synthetic exact task hold", actor, now,
    });
    await reviewPrivacyRequest(db, { actor, requestId: request.id, status: "completed", notes: "Synthetic review", now });
    const held = await db.query<{ state: string }>("SELECT state FROM neo_tasks WHERE participant_id = $1 ORDER BY ordinal", [canonical.userId]);
    assert.deepEqual(held.map((row) => row.state), ["cancelled", "cancelled"]);
    assert.ok(await db.queryOne("SELECT 1 AS held FROM neo_task_events WHERE task_id = $1", [child.id]));
    await assert.rejects(change(db, running, { operation: "wait", reason: "vendor" }), { code: "forbidden" });
    assert.equal((await getNeoTask(db, other, unrelated.id)).state, "created");

    await releasePrivacyLegalHold(db, { actor, holdId: hold.id, notes: "Synthetic release", now });
    await reviewPrivacyRequest(db, { actor, requestId: request.id, status: "completed", notes: "Synthetic fulfilment retry", now });
    assert.equal(await db.queryOne("SELECT id FROM neo_tasks WHERE participant_id = $1", [canonical.userId]), undefined);
    assert.equal(await db.queryOne("SELECT task_id FROM neo_task_events WHERE task_id = $1", [child.id]), undefined);
    const { request: otherRequest } = await createPrivacyDeletionRequest(db, { userId: otherCanonical.userId, phoneNumber: otherCanonical.canonicalPhone });
    await reviewPrivacyRequest(db, { actor, requestId: otherRequest.id, status: "completed", notes: "Synthetic deletion without a hold", now });
    assert.equal(await db.queryOne("SELECT id FROM neo_tasks WHERE id = $1", [unrelated.id]), undefined);
  });
});
