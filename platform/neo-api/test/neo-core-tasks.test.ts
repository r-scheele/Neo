import assert from "node:assert/strict";
import { mkdtemp, readdir, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { createUser } from "../src/commerce/commerce";
import { createNeoTask, getNeoTask, getNeoTaskHistory, settleNeoTask, transitionNeoTask, type NeoTaskActor } from "../src/neo-core/tasks";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { receiveInboxEvent } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant, withCanonicalParticipantLock } from "../src/shared/identity";
import { createPlatformLifecycleRecorder } from "../src/shared/platform/domain-observability";
import { applyPrivacyLegalHold, createPrivacyDeletionRequest, releasePrivacyLegalHold, reviewPrivacyRequest } from "../src/shared/privacy";
import { homesErasureAuthority } from "./homes-erasure-fixture";

const now = "2026-12-22T09:00:00.000Z";
const beforeDeadline = "2026-12-22T11:59:00.000Z";
const afterDeadline = "2026-12-22T12:01:00.000Z";
const deadlineAt = "2026-12-22T12:00:00.000Z";
const leaf = { purpose: "Synthetic form reminder", definition: { version: 1, completion: { kind: "verified_fact" } } } as const;
const parent = { purpose: "Synthetic shops", definition: { version: 1, completion: { kind: "settled_children", minSuccessful: 1 } } } as const;
const owner = participant("+2348019600001");
const other = participant("+2348019600002");

function participant(phone: string, domain: "commerce" | "homes" = "commerce", inboundEventId?: string) {
  const context = canonicalEntryFromVerifiedRoute({ routeId: `test-${domain}`, tenantId: domain === "commerce" ? "neo" : "neo-homes", domain }, phone, inboundEventId)!;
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

type CustomerAction = Parameters<typeof transitionNeoTask>[2]["action"];
type AdapterAction = Parameters<typeof settleNeoTask>[1]["action"];
type FactKind = NonNullable<Extract<AdapterAction, { evidence?: unknown }>["evidence"]>["kind"];

async function fact(
  db: AppDatabase, taskId: string, kind: FactKind, at = now, id: string = randomUUID(),
  options: { receivedAt?: string; effectId?: string; epoch?: number; waitVersion?: number } = {},
) {
  await db.execute(
    `INSERT INTO neo_task_evidence (task_id, id, kind, execution_epoch, received_at, provider_occurred_at, wait_version, effect_id)
     SELECT id, $2, $3, COALESCE($6, execution_epoch), $4, $5,
       CASE WHEN $3 IN ('signal', 'timer', 'human') THEN COALESCE($7, state_version) END,
       CASE WHEN $3 IN ('effect_unknown', 'effect_resolved') THEN $8 END
     FROM neo_tasks WHERE id = $1`,
    [taskId, id, kind, options.receivedAt ?? at, at, options.epoch ?? null, options.waitVersion ?? null, options.effectId ?? "synthetic-effect"],
  );
  return { kind, id };
}

const lockInThisDatabase = `SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
  AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND objid::bigint = (hashtext($1)::bigint & 4294967295)`;

async function change(
  db: AppDatabase, task: { id: string; version: number }, action: CustomerAction | AdapterAction,
  requestId: string = randomUUID(), at = now, actor: NeoTaskActor = owner,
) {
  const input = { taskId: task.id, expectedVersion: task.version, requestId };
  if (action.operation === "pause" || action.operation === "resume" || action.operation === "edit" || action.operation === "cancel") {
    return await transitionNeoTask(db, actor, { ...input, action }, at);
  }
  return await settleNeoTask(db, { ...input, action: action as AdapterAction }, at);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(db: AppDatabase, sql: string, params: unknown[]) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await db.queryOne(sql, params)) return true;
    await delay(10);
  }
  return false;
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
      await assert.rejects(createNeoTask(db, other, { ...leaf, requestId: "foreign-child", parentId: first.id }, now), { code: "not_found" });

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
      for (const prerequisite of [child.id, randomUUID()]) {
        await assert.rejects(createNeoTask(db, owner, {
          ...leaf, requestId: "wrong-sibling", parentId: secondRoot.id, prerequisites: [prerequisite],
        }, now), { code: "invalid", message: "Task operation is not allowed." });
      }
      await change(db, first, { operation: "start" });
      await assert.rejects(change(db, dependent, { operation: "start" }), { code: "invalid" });
      const running = await change(db, child, { operation: "start" });
      await change(db, running, { operation: "complete", evidence: await fact(db, child.id, "completion") });
      assert.equal((await change(db, dependent, { operation: "start" })).state, "running");
      const blockedBy = await createNeoTask(db, owner, { ...leaf, requestId: "blocked-by", parentId: first.id }, now);
      const blocked = await createNeoTask(db, owner, { ...leaf, requestId: "blocked", parentId: first.id, prerequisites: [blockedBy.id] }, now);
      await assert.rejects(change(db, blocked, { operation: "cancel", reason: "prerequisite_unsatisfied" }), { code: "invalid" });
      await change(db, blockedBy, { operation: "cancel" });
      await change(db, blocked, { operation: "cancel", reason: "prerequisite_unsatisfied" });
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
    assert.ok(await db.queryOne("SELECT id FROM neo_tasks WHERE id = $1 AND tenant_id = $2 AND participant_id IS NULL", [task.id, workspace.id]));
  });
});

test("history is atomic, stale races lose, and terminal stops cascade without reopening", async () => {
  await withDb(async (db, schema) => {
    const root = await createNeoTask(db, owner, { ...parent, deadlineAt, requestId: "root" }, now);
    const child = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "child" }, now);
    const running = await change(db, root, { operation: "start" });
    const childRunning = await change(db, child, { operation: "start" });
    const waiting = await change(db, childRunning, { operation: "wait", reason: "vendor" });
    const [waitEvent] = await getNeoTaskHistory(db, owner, child.id);
    assert.equal(waitEvent.reasonCode, "vendor");
    assert.equal(waitEvent.actorKind, "system");
    assert.equal(waitEvent.definitionVersion, 1);
    assert.equal(waitEvent.occurredAt, now);
    assert.equal(waitEvent.recordedAt, now);
    const oldEpochs = (await getNeoTask(db, owner, child.id)).ancestorEpochs;
    const paused = await change(db, running, { operation: "pause" }, "pause-root", "2026-12-22T08:59:59.950Z");
    assert.deepEqual(await change(db, running, { operation: "pause" }, "pause-root"), paused);
    await assert.rejects(change(db, waiting, { operation: "continue", evidence: await fact(db, child.id, "signal") }), { code: "invalid" });

    const peer = openDatabase(testPostgresDatabaseUrl(), { schema });
    try {
      const edit = { operation: "edit" as const, details: { ...parent, purpose: "Synthetic revised shops", deadlineAt,
        definition: { version: 1 as const, completion: { kind: "settled_children" as const, minSuccessful: 2 } } } };
      await assert.rejects(change(db, paused, {
        ...edit, details: { ...edit.details, deadlineAt: "2026-12-22T08:00:00.000Z" },
      }), { code: "invalid" });
      const results = await Promise.allSettled([change(db, paused, edit, "edit-one"), change(peer, paused, edit, "edit-two")]);
      const [success] = results.filter((result) => result.status === "fulfilled");
      const [failure] = results.filter((result) => result.status === "rejected");
      assert.ok(success && failure);
      assert.equal(failure.reason.code, "stale");
      assert.equal(success.value.state, "paused");
      assert.equal(success.value.epoch, paused.epoch + 1, "edit must raise the execution epoch");
      const [edited, pausedEvent, started] = await getNeoTaskHistory(db, owner, root.id);
      assert.equal(edited.minSuccessfulChildren, 2);
      assert.equal(edited.deadlineAt, deadlineAt);
      assert.equal(started.minSuccessfulChildren, 1);
      assert.equal(pausedEvent.recordedAt, now);
      await assert.rejects(transitionNeoTask(db, owner, {
        taskId: root.id, expectedVersion: success.value.version, expectedEpoch: paused.epoch,
        requestId: "stale-execution-epoch", action: { operation: "resume" },
      }, now), { code: "stale" }, "stale execution epoch must be rejected");
      const resumed = await change(db, success.value, { operation: "resume" });
      await assert.rejects(settleNeoTask(db, {
        taskId: child.id, expectedVersion: waiting.version, expectedAncestorEpochs: oldEpochs,
        requestId: "stale-child-wake", action: { operation: "continue", evidence: await fact(db, child.id, "signal") },
      }, now), { code: "stale" });
      await assert.rejects(change(db, resumed, { operation: "expire" }), { code: "invalid" });
      await assert.rejects(change(db, resumed, { operation: "pause" }, "at-deadline", deadlineAt), { code: "invalid" });
      const expired = await change(db, resumed, { operation: "expire" }, "expire", afterDeadline);
      assert.equal(expired.state, "expired");
      assert.equal((await getNeoTaskHistory(db, owner, root.id))[0].occurredAt, deadlineAt);
      assert.equal((await getNeoTaskHistory(db, owner, root.id))[0].recordedAt, afterDeadline);
      const expiredChild = await getNeoTask(db, owner, child.id);
      assert.equal(expiredChild.state, "expired");
      await assert.rejects(change(db, expiredChild, { operation: "resume" }, randomUUID(), deadlineAt), { code: "invalid" });
      assert.deepEqual((await getNeoTaskHistory(db, owner, root.id)).map((event) => event.operation),
        ["expire", "resume", "edit", "pause", "start", "create"]);
      await assert.rejects(db.execute("UPDATE neo_task_events SET operation = 'altered' WHERE task_id = $1", [root.id]), { code: "23514" });
      await assert.rejects(db.execute("UPDATE neo_tasks SET state_version = state_version + 2 WHERE id = $1", [child.id]), { code: "23514" });
      const effect = await createNeoTask(db, owner, { ...leaf, requestId: "effect-reconcile" }, now);
      const reconciling = await change(db, await change(db, effect, { operation: "start" }), { operation: "reconcile", evidence: await fact(db, effect.id, "effect_unknown") });
      const resumedEffect = await change(db, await change(db, reconciling, { operation: "pause" }), { operation: "resume" });
      assert.equal(resumedEffect.state, "reconciling");
      assert.equal(resumedEffect.epoch, reconciling.epoch + 2);
    } finally {
      await peer.close();
    }
  });
});

test("independent waits preserve partial results and parent completion uses persisted evidence", async () => {
  await withDb(async (db, schema) => {
    const root = await createNeoTask(db, owner, { ...parent, requestId: "collection" }, now);
    const first = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "vendor-a" }, now);
    const running = await change(db, root, { operation: "start" });
    const second = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "vendor-b" }, now);
    const firstWait = await change(db, await change(db, first, { operation: "start" }), { operation: "wait", reason: "vendor" });
    const secondWait = await change(db, await change(db, second, { operation: "start" }), { operation: "wait", reason: "vendor" });
    const captured = await getNeoTask(db, owner, firstWait.id);
    const parentWait = await change(db, running, { operation: "wait", reason: "vendor" });
    assert.equal(parentWait.epoch, running.epoch);
    const firstReply = await settleNeoTask(db, {
      taskId: captured.id, expectedVersion: captured.version, expectedEpoch: captured.epoch, expectedAncestorEpochs: captured.ancestorEpochs,
      action: { operation: "continue", evidence: await fact(db, first.id, "signal") }, requestId: "first-reply",
    }, now);
    const parentRunning = await change(db, parentWait, { operation: "continue", evidence: await fact(db, root.id, "signal") });
    await assert.rejects(change(db, firstReply, { operation: "complete" }), { code: "invalid" });
    await change(db, firstReply, { operation: "complete", evidence: await fact(db, first.id, "completion", now, "synthetic:quote") });
    await assert.rejects(change(db, parentRunning, { operation: "complete" }), { code: "invalid" });
    assert.deepEqual((await getNeoTask(db, owner, second.id)).version, secondWait.version);
    await change(db, secondWait, { operation: "cancel" });
    assert.equal((await change(db, parentRunning, { operation: "complete" })).state, "completed");
    assert.equal((await getNeoTask(db, owner, first.id)).evidenceRef, "synthetic:quote");
    await assert.rejects(createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "after-completion" }, now), { code: "invalid" });

    const racingRoot = await createNeoTask(db, owner, { ...parent, requestId: "attach-race" }, now);
    const racingParent = await change(db, racingRoot, { operation: "start" });
    const finished = await createNeoTask(db, owner, { ...leaf, parentId: racingRoot.id, requestId: "ready-child" }, now);
    await change(db, await change(db, finished, { operation: "start" }), { operation: "complete", evidence: await fact(db, finished.id, "completion") });
    const peer = openDatabase(testPostgresDatabaseUrl(), { schema });
    try {
      const [complete, attach] = await Promise.allSettled([
        change(db, racingParent, { operation: "complete" }),
        createNeoTask(peer, owner, { ...leaf, parentId: racingRoot.id, requestId: "competing-attachment" }, now),
      ]);
      assert.notEqual(complete.status, attach.status);
      assert.equal((await getNeoTask(db, owner, racingRoot.id)).state, complete.status === "fulfilled" ? "completed" : "running");
    } finally {
      await peer.close();
    }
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
    await assert.rejects(reviewPrivacyRequest(db, {
      actor, requestId: request.id, status: "rejected", notes: "Synthetic rejection after erasure", now,
    }), /Erasure has already started/);
    await reviewPrivacyRequest(db, { actor, requestId: request.id, status: "completed", notes: "Synthetic fulfilment retry", now });
    assert.equal(await db.queryOne("SELECT id FROM neo_tasks WHERE participant_id = $1", [canonical.userId]), undefined);
    assert.equal(await db.queryOne("SELECT task_id FROM neo_task_events WHERE task_id = $1", [child.id]), undefined);
    const otherIdentity = { userId: otherCanonical.userId, phoneNumber: otherCanonical.canonicalPhone };
    const beforeErasure = await createPrivacyDeletionRequest(db, otherIdentity);
    const rejected = await reviewPrivacyRequest(db, {
      actor, requestId: beforeErasure.request.id, status: "rejected", notes: "Synthetic rejection before erasure", now,
    });
    assert.equal(rejected.status, "rejected");
    assert.equal((await getNeoTask(db, other, unrelated.id)).state, "created");
    const { request: otherRequest } = await createPrivacyDeletionRequest(db, otherIdentity);
    await reviewPrivacyRequest(db, { actor, requestId: otherRequest.id, status: "completed", notes: "Synthetic deletion without a hold", now });
    assert.equal(await db.queryOne("SELECT id FROM neo_tasks WHERE id = $1", [unrelated.id]), undefined);
  });
});

test("whole-account erasure fences a concurrent verified task create without a Homes link", async () => {
  await withDb(async (db, schema) => {
    const canonical = (await resolveCanonicalParticipant(db, owner.context))!;
    assert.equal(await db.queryOne("SELECT id FROM homes_participants WHERE user_id = $1", [canonical.userId]), undefined);
    const admin = await createUser(db, { phoneNumber: "+2348019600005", roles: ["ops_admin"] });
    const { request } = await createPrivacyDeletionRequest(db, { userId: canonical.userId, phoneNumber: canonical.canonicalPhone });
    const { event } = await receiveInboxEvent(db, {
      provider: "synthetic", tenantId: "neo", domain: "commerce", eventType: "whatsapp_message",
      providerEventId: "race", conversationKey: `test-commerce:${canonical.canonicalPhone}`,
      payload: { fromPhoneNumber: canonical.canonicalPhone }, now,
    });
    const oldTurn = participant(canonical.canonicalPhone, "commerce", event.id);
    const existing = await createNeoTask(db, owner, { ...leaf, requestId: "existing-task" }, now);
    const review = openDatabase(testPostgresDatabaseUrl(), { schema });
    const creator = openDatabase(testPostgresDatabaseUrl(), { schema });
    let erasing: ReturnType<typeof reviewPrivacyRequest> | undefined;
    let attempted: ReturnType<typeof createNeoTask> | undefined;
    try {
      await db.transaction(async (tx) => {
        // Pause real review on the existing graph row after it has acquired the canonical lock.
        await tx.queryOne("SELECT id FROM neo_tasks WHERE id = $1 FOR UPDATE", [existing.id]);
        erasing = reviewPrivacyRequest(review, {
          actor: { actorType: "admin", actorId: admin.id }, requestId: request.id, status: "completed", notes: "Synthetic race", now,
        });
        void erasing.catch(() => {});
        const lockKey = `canonical-participant:${canonical.canonicalPhone}`;
        assert.equal(await waitFor(tx, `${lockInThisDatabase} AND granted`, [lockKey]), true, "review must acquire the canonical lock");
        attempted = createNeoTask(creator, oldTurn, { ...leaf, requestId: "pre-erasure-turn" }, now);
        void attempted.catch(() => {});
        assert.equal(await waitFor(tx, `${lockInThisDatabase} AND NOT granted`, [lockKey]), true, "create must wait for review");
      });
      await erasing;
      assert.ok(attempted);
      await assert.rejects(attempted, { name: "InboundMessageErasedError" });
      assert.equal(await db.queryOne("SELECT id FROM neo_tasks"), undefined);
    } finally {
      await Promise.allSettled([erasing, attempted]);
      await creator.close();
      await review.close();
    }
  });
});

test("Homes-only erasure removes a Homes-origin tree, including children attached from Commerce", async () => {
  await withDb(async (db) => {
    const homes = participant(owner.context.phoneNumber, "homes");
    const canonical = (await resolveCanonicalParticipant(db, homes.context))!;
    assert.ok(canonical.participantId);
    const root = await createNeoTask(db, homes, { ...parent, requestId: "homes-root" }, now);
    const child = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "commerce-child" }, now);
    const untouched = await createNeoTask(db, owner, { ...parent, requestId: "commerce-root" }, now);
    const homesChild = await createNeoTask(db, homes, { ...parent, parentId: untouched.id, requestId: "homes-child" }, now);
    const dependent = await createNeoTask(db, owner, {
      ...leaf, parentId: untouched.id, prerequisites: [homesChild.id], requestId: "commerce-dependent",
    }, now);
    const commerceGrandchild = await createNeoTask(db, owner, { ...leaf, parentId: homesChild.id, requestId: "commerce-grandchild" }, now);
    const authority = await homesErasureAuthority(db, "neo-homes", canonical.participantId);
    await deleteHomesParticipantData(db, {
      tenantId: "neo-homes", participantId: canonical.participantId, actorId: `participant:${canonical.participantId}`,
      sourceEventId: "synthetic-homes-erasure", traceId: "synthetic-homes-erasure", authority, now,
    });
    await assert.rejects(getNeoTask(db, owner, root.id), { code: "not_found" });
    await assert.rejects(getNeoTask(db, owner, child.id), { code: "not_found" });
    await assert.rejects(getNeoTask(db, owner, homesChild.id), { code: "not_found" });
    assert.deepEqual(await db.query("SELECT id FROM neo_tasks WHERE id = ANY($1)", [[homesChild.id, commerceGrandchild.id]]), [],
      "Homes children and their Commerce descendants must be physically deleted");
    const stopped = await getNeoTask(db, owner, dependent.id);
    assert.equal(stopped.state, "cancelled");
    assert.equal((await getNeoTaskHistory(db, owner, dependent.id))[0].reasonCode, "prerequisite_unsatisfied");
    await assert.rejects(getNeoTask(db, owner, commerceGrandchild.id), { code: "not_found" });
    assert.equal((await getNeoTask(db, owner, untouched.id)).state, "created");
  });
});

test("adapter settlement obeys verified receipt times, scoped approvals and paused ancestors", async () => {
  await withDb(async (db) => {
    const root = await createNeoTask(db, owner, { ...parent, deadlineAt, requestId: "deadline-root" }, now);
    const child = await createNeoTask(db, owner, { ...leaf, deadlineAt, parentId: root.id, requestId: "deadline-child" }, now);
    const running = await change(db, root, { operation: "start" });
    let current = await change(db, child, { operation: "start" });
    const approval = { kind: "approval", id: "synthetic-approval" } as const;
    const approvalExpires = "2026-12-22T11:58:00.000Z";
    const approvedAt = "2026-12-22T11:57:00.000Z";
    await assert.rejects(change(db, current, { operation: "wait", reason: "payment", evidence: approval }), { code: "invalid" });
    const canonical = (await resolveCanonicalParticipant(db, owner.context))!;
    await db.execute(
      `INSERT INTO platform_pending_confirmations (id, tenant_id, domain, action_type, action_contract_version, payload_schema_version,
        actor_id, subject_type, subject_id, session_id, canonical_payload_json, payload_digest, displayed_summary, status, expires_at,
        idempotency_key, created_at, updated_at)
       VALUES ($1, 'neo', 'neo-task', 'approve', '1', '1', $2, 'neo_task', $3, 'neo-task:' || $3, '{"taskEpoch":1}', 'synthetic',
         'Synthetic approval', 'awaiting_confirmation', $4, $1, $5, $5)`,
      [approval.id, canonical.userId, child.id, approvalExpires, now],
    );
    await db.execute("UPDATE platform_pending_confirmations SET subject_id = $2 WHERE id = $1", [approval.id, root.id]);
    await assert.rejects(change(db, current, { operation: "wait", reason: "payment", evidence: approval }), { code: "invalid" },
      "approval subject must match the task");
    await db.execute("UPDATE platform_pending_confirmations SET subject_id = $2, canonical_payload_json = '{\"taskEpoch\":2}' WHERE id = $1", [approval.id, child.id]);
    await assert.rejects(change(db, current, { operation: "wait", reason: "payment", evidence: approval }), { code: "invalid" },
      "approval epoch must match the task");
    await db.execute("UPDATE platform_pending_confirmations SET canonical_payload_json = '{\"taskEpoch\":1}' WHERE id = $1", [approval.id]);
    current = await change(db, current, { operation: "wait", reason: "payment", evidence: approval });
    await assert.rejects(transitionNeoTask(db, owner, {
      taskId: child.id, requestId: "customer-settlement", expectedVersion: current.version,
      action: { operation: "continue" } as unknown as CustomerAction,
    }, now), { code: "invalid", message: "Invalid customer task operation." }, "customer entry must reject worker operations");
    await db.execute(
      `UPDATE platform_pending_confirmations SET status = 'executing', completed_at = $2,
          confirmation_event_id = 'synthetic-inbound', confirmation_digest = 'synthetic' WHERE id = $1`, [approval.id, approvedAt],
    );
    await assert.rejects(change(db, current, { operation: "continue", evidence: approval }, randomUUID(), beforeDeadline),
      { code: "invalid" }, "approval must be completed");
    await db.execute(
      `UPDATE platform_pending_confirmations SET status = 'completed', completed_at = $2,
          confirmation_event_id = 'synthetic-inbound', confirmation_digest = 'synthetic' WHERE id = $1`, [approval.id, approvedAt],
    );
    await db.execute(
      `INSERT INTO platform_pending_confirmations (id, tenant_id, domain, action_type, action_contract_version, payload_schema_version,
         actor_id, subject_type, subject_id, session_id, canonical_payload_json, payload_digest, displayed_summary, status, expires_at,
         confirmation_event_id, confirmation_digest, idempotency_key, created_at, updated_at, completed_at)
       SELECT 'alternate-approval', tenant_id, domain, action_type, action_contract_version, payload_schema_version,
         actor_id, subject_type, subject_id, session_id, canonical_payload_json, payload_digest, displayed_summary, status, expires_at,
         confirmation_event_id, confirmation_digest, 'alternate-approval', created_at, updated_at, completed_at
       FROM platform_pending_confirmations WHERE id = $1`, [approval.id],
    );
    await assert.rejects(change(db, current, { operation: "continue", evidence: { ...approval, id: "alternate-approval" } },
      randomUUID(), beforeDeadline), { code: "invalid" }, "approval must match the wait's confirmation ID");
    current = await change(db, current, { operation: "continue", evidence: approval }, "verified-approval", beforeDeadline);
    current = await change(db, current, { operation: "wait", reason: "vendor" }, "vendor-wait", beforeDeadline);
    const exactly = await fact(db, child.id, "signal", deadlineAt);
    const late = await fact(db, child.id, "signal", afterDeadline);
    for (const evidence of [exactly, late]) {
      await assert.rejects(change(db, current, { operation: "continue", evidence }, randomUUID(), afterDeadline), { code: "invalid" });
    }
    const timely = await fact(db, child.id, "signal", afterDeadline, randomUUID(), { receivedAt: beforeDeadline });
    const audited = await db.queryOne<{ clamped: boolean; original: boolean }>(
      `SELECT occurred_at = $2::timestamptz AS clamped, provider_occurred_at = $3::timestamptz AS original
       FROM neo_task_evidence WHERE id = $1`, [timely.id, beforeDeadline, afterDeadline],
    );
    assert.deepEqual(audited, { clamped: true, original: true });
    current = await change(db, current, { operation: "continue", evidence: timely }, "timely", afterDeadline);
    const wrongTask = await fact(db, root.id, "completion", beforeDeadline);
    await assert.rejects(change(db, current, { operation: "complete", evidence: wrongTask }, randomUUID(), afterDeadline), { code: "invalid" }, "fact must belong to the task");
    const wrongKind = await fact(db, child.id, "failure", beforeDeadline);
    await assert.rejects(change(db, current, { operation: "complete", evidence: { ...wrongKind, kind: "completion" } }, randomUUID(), afterDeadline), { code: "invalid" }, "stored fact kind must match");
    const wrongEpoch = await fact(db, child.id, "completion", beforeDeadline, randomUUID(), { epoch: 2 });
    await assert.rejects(change(db, current, { operation: "complete", evidence: wrongEpoch }, randomUUID(), afterDeadline), { code: "invalid" }, "stored fact epoch must match");
    const completion = await fact(db, child.id, "completion", "2026-12-22T11:59:59.999999Z");
    assert.equal((await change(db, current, { operation: "complete", evidence: completion }, "valid-fact", afterDeadline)).state, "completed");
    assert.equal((await db.queryOne<{ exact: boolean }>(
      "SELECT event_occurred_at = '2026-12-22T11:59:59.999999Z'::timestamptz AS exact FROM neo_tasks WHERE id = $1", [child.id],
    ))?.exact, true);
    const history = await getNeoTaskHistory(db, owner, child.id);
    assert.deepEqual(history[0].evidence, completion);
    assert.equal((await change(db, running, { operation: "expire" }, "late-parent-timer", afterDeadline)).state, "completed");
    assert.equal((await db.queryOne<{ exact: boolean }>(
      "SELECT event_occurred_at = '2026-12-22T11:59:59.999999Z'::timestamptz AS exact FROM neo_tasks WHERE id = $1", [root.id],
    ))?.exact, true);
    const compensationTask = await createNeoTask(db, owner, { ...leaf, deadlineAt, requestId: "compensation-task" }, now);
    const compensating = await change(db, compensationTask, { operation: "start" });
    const compensation = await fact(db, compensationTask.id, "compensation", "2026-12-22T11:59:59.999999Z");
    assert.equal((await change(db, compensating, { operation: "compensate", evidence: compensation }, "microsecond-compensation", afterDeadline)).state, "compensated");
    assert.equal((await db.queryOne<{ exact: boolean }>(
      "SELECT event_occurred_at = '2026-12-22T11:59:59.999999Z'::timestamptz AS exact FROM neo_tasks WHERE id = $1", [compensationTask.id],
    ))?.exact, true);

    const reconcilingParent = await createNeoTask(db, owner, { ...parent, deadlineAt, requestId: "reconcile-root" }, now);
    const pending = await createNeoTask(db, owner, { ...leaf, deadlineAt, parentId: reconcilingParent.id, requestId: "pending-effect" }, now);
    const activeParent = await change(db, reconcilingParent, { operation: "start" });
    let activeChild = await change(db, pending, { operation: "start" });
    await change(db, activeParent, { operation: "pause" }, "pause-parent", beforeDeadline);
    activeChild = await change(db, activeChild, { operation: "reconcile", evidence: await fact(db, pending.id, "effect_unknown", "2026-12-22T12:01:01.000Z") }, "unknown", afterDeadline);
    assert.equal(activeChild.state, "reconciling");
    activeChild = await change(db, activeChild, { operation: "resolve", evidence: await fact(db, pending.id, "effect_resolved", afterDeadline) }, "resolve", afterDeadline);
    await assert.rejects(change(db, activeChild, { operation: "wait", reason: "scheduled" }, "new-work", afterDeadline), { code: "invalid" });
    assert.equal((await getNeoTaskHistory(db, owner, pending.id))[0].actorKind, "system");
    assert.equal(running.epoch, 1);
  });
});

test("workspace tasks keep shared authority locks without upgrading an existing workspace transaction", async () => {
  await withDb(async (db, schema) => {
    const lead = await createUser(db, { phoneNumber: "+2348019600003", roles: ["merchant_owner"] });
    const member = await createUser(db, { phoneNumber: "+2348019600004", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: lead.id, name: "Synthetic Lock Workspace", environment: "test" });
    await db.execute(
      `INSERT INTO neo_workspace_members (id, workspace_id, user_id, role_id, status, joined_at, updated_at)
       SELECT 'synthetic-member', $1, $2, id, 'active', $3, $3 FROM neo_workspace_roles
       WHERE workspace_id = $1 AND key = 'administrator'`, [workspace.id, member.id, now],
    );
    await db.execute("INSERT INTO neo_workspace_member_scopes VALUES ('synthetic-member', 'workspace', $1)", [workspace.id]);
    const actor = { kind: "workspace" as const, workspaceId: workspace.id, actorUserId: lead.id };
    const memberActor = { ...actor, actorUserId: member.id };
    const peer = openDatabase(testPostgresDatabaseUrl(), { schema });
    const otherPeer = openDatabase(testPostgresDatabaseUrl(), { schema });
    let revoke: Promise<unknown> | undefined;
    let archive: Promise<unknown> | undefined;
    try {
      let shared = 0;
      const ready = deferred<void>();
      const create = (connection: AppDatabase) => connection.transaction(async (tx) => {
        await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [workspace.id]);
        if (++shared === 2) ready.resolve();
        await ready.promise;
        return await createNeoTask(tx, actor, { ...leaf, purpose: "synthetic.related", requestId: "nested-create" }, now);
      });
      const [first, second] = await Promise.all([create(db), create(peer)]);
      assert.deepEqual(first, second);

      let memberTask: { id: string; version: number } | undefined;
      await db.transaction(async (tx) => {
        memberTask = await createNeoTask(tx, memberActor, { ...leaf, purpose: "synthetic.lock-check", requestId: "authority-locks" }, now);
        const memberPid = deferred<number>();
        const workspacePid = deferred<number>();
        revoke = peer.transaction(async (writer) => {
          memberPid.resolve((await writer.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
          await writer.execute("UPDATE neo_workspace_members SET status = 'revoked' WHERE id = 'synthetic-member'");
        });
        archive = otherPeer.transaction(async (writer) => {
          workspacePid.resolve((await writer.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
          await writer.execute("UPDATE neo_workspaces SET status = 'archived', archived_at = $2 WHERE id = $1", [workspace.id, now]);
        });
        void revoke.catch(() => {});
        void archive.catch(() => {});
        const waiting = "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'";
        assert.equal(await waitFor(tx, waiting, [await memberPid.promise]), true, "role removal must wait for the task write");
        assert.equal(await waitFor(tx, waiting, [await workspacePid.promise]), true, "workspace archival must wait for the task write");
      });
      await Promise.all([revoke, archive]);
      assert.ok(memberTask);
      await db.execute("UPDATE neo_workspaces SET status = 'active', archived_at = NULL WHERE id = $1", [workspace.id]);
      await assert.rejects(change(db, memberTask, { operation: "start" }), { code: "forbidden" });
    } finally {
      await Promise.allSettled([revoke, archive]);
      await otherPeer.close();
      await peer.close();
    }
  });
});

test("a Homes-origin hold preserves the stopped subtree and an account erase cannot be rejected after it starts", async () => {
  await withDb(async (db) => {
    const homes = participant(owner.context.phoneNumber, "homes");
    const canonical = (await resolveCanonicalParticipant(db, homes.context))!;
    const admin = await createUser(db, { phoneNumber: "+2348019600005", roles: ["ops_admin"] });
    const actor = { actorType: "admin" as const, actorId: admin.id };
    const outer = await createNeoTask(db, owner, { ...parent, requestId: "held-commerce-root" }, now);
    const root = await createNeoTask(db, homes, { ...parent, parentId: outer.id, requestId: "held-homes-root" }, now);
    const dependent = await createNeoTask(db, owner, {
      ...leaf, parentId: outer.id, prerequisites: [root.id], requestId: "held-prerequisite-dependent",
    }, now);
    const child = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "held-commerce-child" }, now);
    const { request } = await createPrivacyDeletionRequest(db, { userId: canonical.userId, phoneNumber: canonical.canonicalPhone });
    const hold = await applyPrivacyLegalHold(db, {
      requestId: request.id, category: "conversation_records", scopeReference: `neo-tasks:${canonical.userId}`,
      legalBasis: "Synthetic legal obligation", notes: "Synthetic exact task hold", actor, now,
    });
    const authority = await homesErasureAuthority(db, "neo-homes", canonical.participantId!);
    await deleteHomesParticipantData(db, {
      tenantId: "neo-homes", participantId: canonical.participantId!, actorId: `participant:${canonical.participantId}`,
      sourceEventId: "held-homes-erasure", traceId: "held-homes-erasure", authority, now,
    });
    assert.equal((await db.queryOne<{ state: string }>("SELECT state FROM neo_tasks WHERE id = $1", [child.id]))?.state, "cancelled", "Homes task under hold must remain stopped");
    await assert.rejects(getNeoTask(db, owner, child.id), { code: "not_found" });
    assert.equal((await db.queryOne<{ state: string }>("SELECT state FROM neo_tasks WHERE id = $1", [dependent.id]))?.state, "cancelled");
    await assert.rejects(reviewPrivacyRequest(db, {
      actor, requestId: request.id, status: "rejected", notes: "Synthetic rejection", now,
    }), /Erasure has already started/);
    await releasePrivacyLegalHold(db, { actor, holdId: hold.id, notes: "Synthetic release", now });
    await reviewPrivacyRequest(db, { actor, requestId: request.id, status: "completed", notes: "Synthetic completion", now });
    assert.equal(await db.queryOne("SELECT id FROM neo_tasks WHERE id = $1", [root.id]), undefined);

    const otherHomes = participant(other.context.phoneNumber, "homes");
    const otherCanonical = (await resolveCanonicalParticipant(db, otherHomes.context))!;
    const otherTask = await createNeoTask(db, otherHomes, { ...leaf, requestId: "rejected-hold-task" }, now);
    const { request: rejectedRequest } = await createPrivacyDeletionRequest(db, {
      userId: otherCanonical.userId, phoneNumber: otherCanonical.canonicalPhone,
    });
    await applyPrivacyLegalHold(db, {
      requestId: rejectedRequest.id, category: "conversation_records", scopeReference: `neo-tasks:${otherCanonical.userId}`,
      legalBasis: "Synthetic legal obligation", notes: "Synthetic hold before review", actor, now,
    });
    await reviewPrivacyRequest(db, { actor, requestId: rejectedRequest.id, status: "rejected", notes: "Synthetic rejection before erasure", now });
    const otherAuthority = await homesErasureAuthority(db, "neo-homes", otherCanonical.participantId!);
    await deleteHomesParticipantData(db, {
      tenantId: "neo-homes", participantId: otherCanonical.participantId!, actorId: `participant:${otherCanonical.participantId}`,
      sourceEventId: "rejected-hold-erasure", traceId: "rejected-hold-erasure", authority: otherAuthority, now,
    });
    assert.equal(await db.queryOne("SELECT id FROM neo_tasks WHERE id = $1", [otherTask.id]), undefined);
  });
});

test("facts are immutable and single use, and only answer their own wait or effect", async () => {
  await withDb(async (db) => {
    const task = await createNeoTask(db, owner, { ...leaf, requestId: "fact-boundaries" }, now);
    await assert.rejects(db.execute("DELETE FROM neo_tasks WHERE id = $1", [task.id]), { code: "23514" }, "direct deletion requires erasure authority");
    await assert.rejects(db.execute(
      `UPDATE neo_tasks SET operation = 'start', state = 'running', state_version = state_version + 1, event_key = 'forged-start'
       WHERE id = $1`, [task.id],
    ), { code: "23514" }, "database must reject a customer actor for worker operations");

    const running = await change(db, task, { operation: "start" });
    const waiting = await change(db, running, { operation: "wait", reason: "vendor" });
    await assert.rejects(db.execute(
      `UPDATE neo_tasks SET operation = 'continue', state = 'running', state_version = state_version + 1,
        wait_reason = NULL, event_key = 'forged-signal', evidence_kind = 'signal', evidence_ref = 'unverified' WHERE id = $1`, [task.id],
    ), { code: "23514" }, "database must reject a continuation without a verified fact");
    const wrongWait = await fact(db, task.id, "signal", now, randomUUID(), { waitVersion: waiting.version - 1 });
    await assert.rejects(change(db, waiting, { operation: "continue", evidence: wrongWait }), { code: "invalid" });
    const answer = await fact(db, task.id, "signal");
    const reply = await change(db, waiting, { operation: "continue", evidence: answer }, "reply");
    assert.deepEqual(await change(db, waiting, { operation: "continue", evidence: answer }, "reply"), reply);
    assert.equal((await db.queryOne<{ consumed_version: number }>(
      "SELECT consumed_version FROM neo_task_evidence WHERE task_id = $1 AND id = $2", [task.id, answer.id],
    ))?.consumed_version, reply.version);
    await assert.rejects(db.execute(
      "UPDATE neo_task_evidence SET consumed_version = NULL WHERE task_id = $1 AND id = $2", [task.id, answer.id],
    ), { code: "23514" });
    await assert.rejects(db.execute(
      "DELETE FROM neo_task_evidence WHERE task_id = $1 AND id = $2", [task.id, answer.id],
    ), { code: "23514" });
    const waitingAgain = await change(db, reply, { operation: "wait", reason: "vendor" });
    await assert.rejects(change(db, waitingAgain, { operation: "continue", evidence: answer }), { code: "invalid" });
    const secondReply = await change(db, waitingAgain, { operation: "continue", evidence: await fact(db, task.id, "signal") });

    for (const [operation, state, kind] of [
      ["complete", "completed", "completion"], ["fail", "failed", "failure"], ["reconcile", "reconciling", "effect_unknown"],
    ] as const) {
      await assert.rejects(db.execute(
        `UPDATE neo_tasks SET operation = $2, state = $3, state_version = state_version + 1, event_key = 'forged-fact',
          evidence_kind = $4, evidence_ref = 'unverified' WHERE id = $1`, [task.id, operation, state, kind],
      ), { code: "23514" }, "database must reject an unverified fact");
    }

    const unknownA = await fact(db, task.id, "effect_unknown", now, randomUUID(), { effectId: "effect-a" });
    const unknownB = await fact(db, task.id, "effect_unknown", now, randomUUID(), { effectId: "effect-b" });
    let active = await change(db, secondReply, { operation: "reconcile", evidence: unknownA });
    active = await change(db, active, { operation: "reconcile", evidence: unknownB });
    await assert.rejects(db.execute(
      `UPDATE neo_tasks SET operation = 'resolve', state = 'running', state_version = state_version + 1,
        event_key = 'forged-resolution', evidence_kind = 'effect_resolved', evidence_ref = 'unverified' WHERE id = $1`, [task.id],
    ), { code: "23514" }, "database must reject a resolution without a verified fact");
    const unmatched = await fact(db, task.id, "effect_resolved", now, randomUUID(), { effectId: "effect-other" });
    await assert.rejects(change(db, active, { operation: "resolve", evidence: unmatched }), { code: "invalid" });
    const resolvedA = await fact(db, task.id, "effect_resolved", now, randomUUID(), { effectId: "effect-a" });
    active = await change(db, active, { operation: "resolve", evidence: resolvedA });
    assert.equal(active.state, "reconciling");
    await assert.rejects(change(db, active, { operation: "resolve", evidence: resolvedA }), { code: "invalid" });
    const oldResolution = await fact(db, task.id, "effect_resolved", now, randomUUID(), { effectId: "effect-b" });
    const paused = await change(db, active, { operation: "pause" });
    active = await change(db, paused, { operation: "resume" });
    assert.equal(active.state, "reconciling");
    await assert.rejects(change(db, active, { operation: "resolve", evidence: oldResolution }), { code: "invalid" });
    const resolvedB = await fact(db, task.id, "effect_resolved", now, randomUUID(), { effectId: "effect-b" });
    assert.equal((await change(db, active, { operation: "resolve", evidence: resolvedB })).state, "running");
  });
});

test("task erasure holds and rejection take the canonical lock on the test database", async () => {
  await withDb(async (db, schema) => {
    const canonical = (await resolveCanonicalParticipant(db, owner.context))!;
    const admin = await createUser(db, { phoneNumber: "+2348019600005", roles: ["ops_admin"] });
    const actor = { actorType: "admin" as const, actorId: admin.id };
    const { request } = await createPrivacyDeletionRequest(db, { userId: canonical.userId, phoneNumber: canonical.canonicalPhone });
    const peer = openDatabase(testPostgresDatabaseUrl(), { schema });
    try {
      async function verifyLock<T>(makeChange: () => Promise<T>, message: string) {
        let pending: Promise<T> | undefined;
        try {
          await withCanonicalParticipantLock(db, canonical.canonicalPhone, async (tx) => {
            pending = makeChange();
            void pending.catch(() => {});
            assert.equal(await waitFor(tx, `${lockInThisDatabase} AND NOT granted`, [`canonical-participant:${canonical.canonicalPhone}`]), true, message);
          });
        } finally {
          await pending;
        }
      }
      await verifyLock(() => applyPrivacyLegalHold(peer, {
        requestId: request.id, category: "conversation_records", scopeReference: `neo-tasks:${canonical.userId}`,
        legalBasis: "Synthetic legal obligation", notes: "Synthetic hold", actor, now,
      }), "task hold must wait for the canonical lock");
      await verifyLock(() => reviewPrivacyRequest(peer, {
        actor, requestId: request.id, status: "rejected", notes: "Synthetic rejection", now,
      }), "rejection must wait for the canonical lock");
    } finally {
      await peer.close();
    }
  });
});

test("a populated pre-175 fulfilment attempt still prevents rejection after upgrading", async () => {
  const previous = await mkdtemp(join(tmpdir(), "neo-task-previous-migrations-"));
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  try {
    for (const file of await readdir("db/migrations")) {
      // The programme base already has 176. Exercise applying 175 to that populated schema.
      if (/^\d+_.*\.sql$/.test(file) && Number(file.split("_")[0]) <= 176 && file !== "175_neo_tasks.sql") {
        await copyFile(join("db/migrations", file), join(previous, file));
      }
    }
    await runMigrations(db, previous);
    const canonical = (await resolveCanonicalParticipant(db, owner.context))!;
    const admin = await createUser(db, { phoneNumber: "+2348019600005", roles: ["ops_admin"] });
    const { request } = await createPrivacyDeletionRequest(db, { userId: canonical.userId, phoneNumber: canonical.canonicalPhone });
    await db.execute("UPDATE privacy_requests SET status = 'fulfilment_blocked' WHERE id = $1", [request.id]);
    await db.execute(
      `INSERT INTO privacy_fulfilment_tasks (id, privacy_request_id, plan_version, category, handler_version, operation,
        subject_reference, idempotency_key, status, attempt_count, next_attempt_at, created_at, updated_at)
       VALUES ('previous-task', $1, 'previous', 'conversation_records', 'previous', 'delete',
         'synthetic-subject', 'previous-task', 'blocked', 1, $2, $2, $2)`, [request.id, now],
    );
    const priorOwner = (await resolveCanonicalParticipant(db, other.context))!;
    const { request: heldRequest } = await createPrivacyDeletionRequest(db, {
      userId: priorOwner.userId, phoneNumber: priorOwner.canonicalPhone,
    });
    await db.execute("UPDATE privacy_requests SET status = 'fulfilment_blocked' WHERE id = $1", [heldRequest.id]);
    await createPlatformLifecycleRecorder(db, {
      traceId: `privacy:${heldRequest.id}`, tenantId: "neo", domain: "commerce",
      sourceType: "privacy_request", sourceId: heldRequest.id, actorId: priorOwner.userId, executionId: heldRequest.id,
    }).record({
      eventKey: `${heldRequest.id}:previous-execution`, stage: "action", outcome: "started",
      code: "privacy.fulfilment.requested", occurredAt: now, metadata: { executionEnabled: true },
    });
    const plannedOwner = (await resolveCanonicalParticipant(db, participant("+2348019600007").context))!;
    const { request: releasedRequest } = await createPrivacyDeletionRequest(db, {
      userId: plannedOwner.userId, phoneNumber: plannedOwner.canonicalPhone,
    });
    await db.execute("UPDATE privacy_requests SET status = 'fulfilment_blocked' WHERE id = $1", [releasedRequest.id]);
    await createPlatformLifecycleRecorder(db, {
      traceId: `privacy:${releasedRequest.id}`, tenantId: "neo", domain: "commerce",
      sourceType: "privacy_request", sourceId: releasedRequest.id, actorId: plannedOwner.userId, executionId: releasedRequest.id,
    }).record({
      eventKey: `${releasedRequest.id}:fulfilment:previous:requested`, stage: "action", outcome: "started",
      code: "privacy.fulfilment.requested", occurredAt: now, metadata: { executionEnabled: false },
    });
    // On the previous release, planning could occupy the idempotent start event key.
    // Releasing a hold reset the task to pending, but its completed event survived.
    await db.execute(
      `INSERT INTO privacy_fulfilment_tasks (id, privacy_request_id, plan_version, category, handler_version, operation,
        subject_reference, idempotency_key, status, attempt_count, next_attempt_at, created_at, updated_at)
       VALUES ('previous-held-task', $1, 'previous', 'conversation_records', 'previous', 'delete',
         'synthetic-subject', 'previous-held-task', 'pending', 0, $2, $2, $2)`, [releasedRequest.id, now],
    );
    await db.execute(
      `INSERT INTO privacy_fulfilment_task_events (id, privacy_fulfilment_task_id, privacy_request_id,
        event_type, actor_type, actor_id, evidence_json, created_at)
       VALUES ('previous-hold-applied', 'previous-held-task', $1, 'completed', 'system', 'privacy-fulfilment',
         '{"reasonCode":"legal_hold_applied"}', $2)`, [releasedRequest.id, now],
    );
    await runMigrations(db);
    assert.equal(await db.queryOne("SELECT 1 FROM neo_task_erased_participants WHERE participant_id = $1", [canonical.userId]), undefined);
    await assert.rejects(reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id }, requestId: request.id, status: "rejected", notes: "Synthetic rejection", now,
    }), /Erasure has already started/);
    await assert.rejects(reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id }, requestId: heldRequest.id, status: "rejected",
      notes: "Synthetic rejection after legacy execution with held categories", now,
    }), /Erasure has already started/);
    await assert.rejects(reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id }, requestId: releasedRequest.id, status: "rejected",
      notes: "Synthetic rejection after a previous hold was released", now,
    }), /Erasure has already started/, "a previous hold must prevent rejection after release");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM privacy_requests WHERE id = $1", [request.id]))?.status, "fulfilment_blocked");
    await createNeoTask(db, participant("+2348019600006"), { ...leaf, requestId: "rollback-private-content" }, now);
    await db.transaction(async (tx) => {
      await tx.execute("TRUNCATE TABLE neo_task_evidence, neo_task_events, neo_task_dependencies, neo_tasks");
    });
    assert.equal((await db.queryOne<{ count: number }>("SELECT count(*) FROM neo_tasks"))?.count, 0);
    assert.ok(await db.queryOne("SELECT id FROM privacy_fulfilment_tasks WHERE id = 'previous-task'"));
  } finally {
    await db.close();
    await rm(previous, { recursive: true, force: true });
  }
});
