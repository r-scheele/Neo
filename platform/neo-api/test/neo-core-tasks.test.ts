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
import { claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation } from "../src/shared/platform/domain-confirmation";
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
type FactKind = Exclude<NonNullable<Extract<AdapterAction, { evidence?: unknown }>["evidence"]>["kind"],
  "approval" | "approval_declined" | "approval_timeout">;
type AncestorFence = Awaited<ReturnType<typeof getNeoTask>>["ancestorEpochs"];

async function fact(
  db: AppDatabase, taskId: string, kind: FactKind, at = now, id: string = randomUUID(),
  options: { receivedAt?: string; effectId?: string; epoch?: number; waitVersion?: number; unknownId?: string; ancestorEpochs?: AncestorFence } = {},
) {
  await db.execute(
    `INSERT INTO neo_task_evidence (task_id, id, kind, execution_epoch, received_at, provider_occurred_at, wait_version, effect_id, unknown_fact_id, ancestor_epochs)
     SELECT id, $2, $3, COALESCE($6, execution_epoch), $4, $5,
       CASE WHEN $3 IN ('signal', 'timer', 'human', 'wait_timeout') THEN COALESCE($7, state_version) END,
       CASE WHEN $3 IN ('effect_unknown', 'effect_resolved') THEN $8 END,
       CASE WHEN $3 = 'effect_resolved' THEN COALESCE($9, (
         SELECT fact.id FROM neo_task_evidence fact WHERE fact.task_id = $1 AND fact.effect_id = $8 AND fact.kind = 'effect_unknown'
           AND neo_task_fact_is_open(fact.task_id, fact.id)
       )) END, COALESCE($10::jsonb, neo_task_ancestor_epochs(parent_id))
     FROM neo_tasks WHERE id = $1 ON CONFLICT (task_id, id) DO NOTHING`,
    [taskId, id, kind, options.receivedAt ?? at, at, options.epoch ?? null, options.waitVersion ?? null, options.effectId ?? "synthetic-effect", options.unknownId ?? null,
      options.ancestorEpochs ? JSON.stringify(options.ancestorEpochs) : null],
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
  const fence = await db.queryOne<{ epochs: AncestorFence }>(
    "SELECT neo_task_ancestor_epochs(parent_id) AS epochs FROM neo_tasks WHERE id = $1", [task.id],
  );
  return await settleNeoTask(db, { ...input, expectedAncestorEpochs: fence?.epochs ?? [], action: action as AdapterAction }, at);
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
    // Inside a transaction PostgreSQL keeps showing the activity it saw first.
    await db.query("SELECT pg_stat_clear_snapshot()");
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
      assert.equal((await getNeoTask(db, owner, blocked.id)).state, "cancelled");
      assert.equal((await getNeoTaskHistory(db, owner, blocked.id))[0].reasonCode, "prerequisite_unsatisfied");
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
    const tail = await createNeoTask(db, owner, {
      ...leaf, parentId: untouched.id, prerequisites: [dependent.id], requestId: "dependent-tail",
    }, now);
    const otherHomes = (await resolveCanonicalParticipant(db, participant(other.context.phoneNumber, "homes").context))!;
    await assert.rejects(db.execute(
      `INSERT INTO neo_tasks (id, participant_id, purpose, state, state_version, changed_at, event_occurred_at,
         operation, actor_kind, actor_id, event_key, request_fingerprint, origin_tenant_id, origin_domain,
         origin_homes_participant_id, initiated_by_user_id)
       SELECT 'synthetic-wrong-homes-origin', participant_id, purpose, state, state_version, changed_at, event_occurred_at,
         operation, actor_kind, actor_id, 'synthetic-wrong-origin', request_fingerprint, origin_tenant_id, origin_domain,
         $2, initiated_by_user_id FROM neo_tasks WHERE id = $1`, [homesChild.id, otherHomes.participantId],
    ), /Homes origin is unavailable/, "SQL refuses a Homes origin owned by somebody else");
    await change(db, untouched, { operation: "start" });
    const runningHomes = await change(db, homesChild, { operation: "start" });
    const runningGrandchild = await change(db, commerceGrandchild, { operation: "start" });
    await change(db, runningGrandchild, { operation: "complete", evidence: await fact(db, commerceGrandchild.id, "completion") });
    await change(db, runningHomes, { operation: "complete" });
    await change(db, dependent, { operation: "start" });
    const admin = await createUser(db, { phoneNumber: "+2348019600005", roles: ["ops_admin"] });
    const { request } = await createPrivacyDeletionRequest(db, { userId: canonical.userId, phoneNumber: canonical.canonicalPhone });
    await applyPrivacyLegalHold(db, {
      requestId: request.id, category: "conversation_records", scopeReference: `neo-tasks:${canonical.userId}`,
      legalBasis: "Synthetic legal obligation", notes: "Synthetic expired hold",
      actor: { actorType: "admin", actorId: admin.id }, now: "2026-12-22T08:00:00.000Z", expiresAt: now,
    });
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
    assert.equal(stopped.state, "cancelled", "a completed prerequisite is cancelled downstream when its evidence is erased");
    assert.equal((await getNeoTask(db, owner, tail.id)).state, "cancelled");
    assert.equal((await getNeoTaskHistory(db, owner, dependent.id))[0].reasonCode, "prerequisite_unsatisfied");
    await assert.rejects(getNeoTask(db, owner, commerceGrandchild.id), { code: "not_found" });
    assert.equal((await getNeoTask(db, owner, untouched.id)).state, "running");
  });
});

test("adapter settlement obeys verified receipt times, scoped approvals and paused ancestors", async () => {
  await withDb(async (db) => {
    const root = await createNeoTask(db, owner, { ...parent, deadlineAt, requestId: "deadline-root" }, now);
    const child = await createNeoTask(db, owner, { ...leaf, deadlineAt, parentId: root.id, requestId: "deadline-child" }, now);
    const running = await change(db, root, { operation: "start" });
    let current = await change(db, child, { operation: "start" });
    const approvedScope = { taskEpoch: 1, taskAncestorEpochs: (await getNeoTask(db, owner, child.id)).ancestorEpochs };
    const approval = { kind: "approval", id: "synthetic-approval" } as const;
    const approvalExpires = "2026-12-22T11:58:00.000Z";
    const approvedAt = "2026-12-22T11:57:00.000Z";
    await assert.rejects(change(db, current, { operation: "wait", reason: "payment", evidence: approval }), { code: "invalid" });
    const canonical = (await resolveCanonicalParticipant(db, owner.context))!;
    await db.execute(
      `INSERT INTO platform_pending_confirmations (id, tenant_id, domain, action_type, action_contract_version, payload_schema_version,
        actor_id, subject_type, subject_id, session_id, canonical_payload_json, payload_digest, displayed_summary, status, expires_at,
        idempotency_key, created_at, updated_at)
       VALUES ($1, 'neo', 'neo-task', 'approve', '1', '1', $2, 'neo_task', $3, 'neo-task:' || $3, $6, 'synthetic',
         'Synthetic approval', 'awaiting_confirmation', $4, $1, $5, $5)`,
      [approval.id, canonical.userId, child.id, approvalExpires, now, JSON.stringify(approvedScope)],
    );
    await db.execute("UPDATE platform_pending_confirmations SET subject_id = $2 WHERE id = $1", [approval.id, root.id]);
    await assert.rejects(change(db, current, { operation: "wait", reason: "payment", evidence: approval }), { code: "invalid" },
      "approval subject must match the task");
    await db.execute("UPDATE platform_pending_confirmations SET subject_id = $2, canonical_payload_json = $3 WHERE id = $1", [approval.id, child.id, JSON.stringify({ ...approvedScope, taskEpoch: 2 })]);
    await assert.rejects(change(db, current, { operation: "wait", reason: "payment", evidence: approval }), { code: "invalid" },
      "approval epoch must match the task");
    await db.execute("UPDATE platform_pending_confirmations SET canonical_payload_json = '{\"taskEpoch\":1}' WHERE id = $1", [approval.id]);
    await assert.rejects(change(db, current, { operation: "wait", reason: "payment", evidence: approval }), { code: "invalid" },
      "a child approval must bind its ancestor chain");
    await db.execute("UPDATE platform_pending_confirmations SET canonical_payload_json = $2 WHERE id = $1", [approval.id, JSON.stringify(approvedScope)]);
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
    const late = await fact(db, child.id, "signal", beforeDeadline, randomUUID(), { receivedAt: afterDeadline });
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
    const tail = await createNeoTask(db, owner, {
      ...leaf, parentId: outer.id, prerequisites: [dependent.id], requestId: "held-dependent-tail",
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
    assert.equal((await getNeoTask(db, owner, tail.id)).state, "cancelled");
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
    const unmatched = await fact(db, task.id, "effect_resolved", now, randomUUID(), { effectId: "effect-other", unknownId: unknownA.id });
    await assert.rejects(change(db, active, { operation: "resolve", evidence: unmatched }), { code: "invalid" });
    const resolvedA = await fact(db, task.id, "effect_resolved", now, randomUUID(), { effectId: "effect-a" });
    active = await change(db, active, { operation: "resolve", evidence: resolvedA });
    assert.equal(active.state, "reconciling");
    const retriedA = await fact(db, task.id, "effect_unknown", now, randomUUID(), { effectId: "effect-a" });
    assert.deepEqual(await fact(db, task.id, "effect_unknown", now, retriedA.id, { effectId: "effect-a" }), retriedA);
    await assert.rejects(fact(db, task.id, "effect_unknown", now, randomUUID(), { effectId: "effect-a" }), /already has an open unknown/);
    active = await change(db, active, { operation: "reconcile", evidence: retriedA });
    await assert.rejects(change(db, active, { operation: "resolve", evidence: resolvedA }), { code: "invalid" });
    const oldResolution = await fact(db, task.id, "effect_resolved", now, randomUUID(), { effectId: "effect-b" });
    const paused = await change(db, active, { operation: "pause" });
    active = await change(db, paused, { operation: "resume" });
    assert.equal(active.state, "reconciling");
    await assert.rejects(change(db, active, { operation: "resolve", evidence: oldResolution }), { code: "invalid" });
    const resolvedB = await fact(db, task.id, "effect_resolved", now, randomUUID(), { effectId: "effect-b" });
    active = await change(db, active, { operation: "resolve", evidence: resolvedB });
    assert.equal(active.state, "reconciling", "a resolved effect can become unknown again");
    const resolvedRetry = await fact(db, task.id, "effect_resolved", now, randomUUID(), { effectId: "effect-a", unknownId: retriedA.id });
    const backToRunning = await change(db, active, { operation: "resolve", evidence: resolvedRetry });
    assert.equal(backToRunning.state, "running");
    await fact(db, task.id, "effect_unknown", now, randomUUID(), { effectId: "effect-a" });
    const completion = await fact(db, task.id, "completion");
    await assert.rejects(change(db, backToRunning, { operation: "complete", evidence: completion }), { code: "invalid" },
      "completion refuses an effect that becomes unknown in a later epoch");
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
    // Exercise the phase A rollback with the phase A schema. Migration 177 has dependent wake records.
    await copyFile("db/migrations/175_neo_tasks.sql", join(previous, "175_neo_tasks.sql"));
    await runMigrations(db, previous);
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
    const retainedOwner = participant("+2348019600006");
    const retained = await createNeoTask(db, retainedOwner, { ...leaf, requestId: "rollback-private-content" }, now);
    for (let repeat = 0; repeat < 2; repeat++) {
      await runMigrations(db, previous);
      assert.equal((await getNeoTask(db, retainedOwner, retained.id)).version, 1);
      assert.equal((await db.queryOne<{ count: number }>(
        "SELECT count(*) FROM schema_migrations WHERE id = '175_neo_tasks.sql'",
      ))?.count, 1);
    }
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

test("prerequisite failure stops a long sibling chain and a task tree is limited to 20 levels", async () => {
  await withDb(async (db) => {
    const root = await createNeoTask(db, owner, { ...parent, requestId: "chain-root" }, now);
    const first = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "chain-first" }, now);
    await db.execute(
      `INSERT INTO neo_tasks (id, participant_id, parent_id, purpose, state, state_version, changed_at, event_occurred_at,
          operation, actor_kind, actor_id, event_key, request_fingerprint, origin_tenant_id, origin_domain, initiated_by_user_id)
       SELECT 'chain-' || n, participant_id, $1, 'Synthetic chain', 'created', 1, $2, $2,
          'create', 'participant', initiated_by_user_id, 'chain-create:' || n, repeat('0', 64), origin_tenant_id, origin_domain, initiated_by_user_id
       FROM neo_tasks CROSS JOIN generate_series(1, 700) n WHERE id = $3 ORDER BY n`, [root.id, now, first.id],
    );
    await db.execute(
      `INSERT INTO neo_task_dependencies (owner_key, parent_id, task_id, prerequisite_id)
       SELECT owner_key, $1, 'chain-' || n, CASE WHEN n = 1 THEN $2 ELSE 'chain-' || (n - 1) END
       FROM neo_tasks CROSS JOIN generate_series(1, 700) n WHERE id = $2`, [root.id, first.id],
    );
    await change(db, root, { operation: "start" });
    const running = await change(db, first, { operation: "start" });
    await change(db, running, { operation: "fail", evidence: await fact(db, first.id, "failure") });
    assert.equal((await db.queryOne<{ count: number }>(
      "SELECT count(*) FROM neo_tasks WHERE parent_id = $1 AND state = 'cancelled' AND reason_code = 'prerequisite_unsatisfied'", [root.id],
    ))?.count, 700);
    await assert.rejects(createNeoTask(db, owner, {
      ...leaf, parentId: root.id, prerequisites: [first.id], requestId: "already-failed",
    }, now), { code: "invalid" });

    const deep = await createNeoTask(db, owner, { ...parent, requestId: "depth-1" }, now);
    let parentId = deep.id;
    for (let depth = 2; depth <= 20; depth++) {
      parentId = (await createNeoTask(db, owner, { ...parent, parentId, requestId: `depth-${depth}` }, now)).id;
    }
    await assert.rejects(createNeoTask(db, owner, { ...leaf, parentId, requestId: "depth-21" }, now),
      { code: "invalid", message: "Task nesting may contain at most 20 levels" });
    await change(db, deep, { operation: "cancel" });
    assert.equal((await getNeoTask(db, owner, parentId)).state, "cancelled");
  });
});

test("approval claims and two typed unsuccessful wait outcomes use their persisted proof", async () => {
  await withDb(async (db) => {
    const actor = (await resolveCanonicalParticipant(db, owner.context))!;
    const task = await createNeoTask(db, owner, { ...leaf, deadlineAt, requestId: "wait-outcomes" }, now);
    let running = await change(db, task, { operation: "start" });
    const registration = {
      schemaVersion: "neo-domain-confirmation-registration-v1",
      domain: "neo-task",
      actionContractVersion: "synthetic-action-v1",
      codecs: { payment: { payloadSchemaVersion: "synthetic-payment-v1", validate: (_payload: { taskEpoch: number }) => {} } },
    } as const;
    const binding = { tenantId: "neo", actorId: actor.userId, subjectId: task.id, sessionId: `neo-task:${task.id}` };
    const makeApproval = (expiresAt: string) => createDomainConfirmation(db, registration, {
      ...binding, actionType: "payment", subjectType: "neo_task", payload: { taskEpoch: 1 },
      displayedSummary: "Synthetic approval", expiresAt, idempotencyKey: randomUUID(), now,
    });
    const expired = await makeApproval(now);
    await assert.rejects(change(db, running, { operation: "wait", reason: "payment",
      evidence: { kind: "approval", id: expired.confirmation.id } }), { code: "invalid" }, "expired approval cannot open a wait");
    const timely = await makeApproval("2026-12-22T11:00:00.000Z");
    const approval = { kind: "approval", id: timely.confirmation.id } as const;
    let waiting = await change(db, running, { operation: "wait", reason: "payment", evidence: approval });
    const declined = { kind: "approval_declined", id: approval.id } as const;
    await assert.rejects(change(db, waiting, { operation: "approval_declined", evidence: declined }), { code: "invalid" });
    await claimDomainConfirmation(db, registration, {
      ...binding, token: timely.token, confirmationEventId: "synthetic-customer-reply", now: "2026-12-22T10:59:59.900Z",
    });
    await assert.rejects(change(db, waiting, { operation: "approval_timeout", evidence: { kind: "approval_timeout", id: approval.id } },
      randomUUID(), afterDeadline), { code: "invalid" }, "a successful claim prevents approval timeout");
    await completeDomainConfirmation(db, registration, {
      tenantId: binding.tenantId, id: approval.id, result: {}, now: afterDeadline,
    });
    await db.execute("UPDATE platform_pending_confirmations SET confirmation_event_id = NULL WHERE id = $1", [approval.id]);
    await assert.rejects(change(db, waiting, { operation: "continue", evidence: approval }, randomUUID(), afterDeadline),
      { code: "invalid" }, "approval must have a confirmation event");
    await db.execute("UPDATE platform_pending_confirmations SET confirmation_event_id = 'synthetic-customer-reply' WHERE id = $1", [approval.id]);
    running = await change(db, waiting, { operation: "continue", evidence: approval }, randomUUID(), afterDeadline);
    assert.equal((await getNeoTaskHistory(db, owner, task.id))[0].occurredAt, "2026-12-22T10:59:59.900Z");

    const otherTask = await createNeoTask(db, owner, { ...leaf, requestId: "legacy-approval" }, now);
    const otherRunning = await change(db, otherTask, { operation: "start" });
    const legacy = await createDomainConfirmation(db, registration, {
      ...binding, subjectId: otherTask.id, sessionId: `neo-task:${otherTask.id}`, actionType: "payment",
      subjectType: "neo_task", payload: { taskEpoch: 1 }, displayedSummary: "Synthetic legacy approval",
      expiresAt: deadlineAt, idempotencyKey: randomUUID(), now,
    });
    const legacyEvidence = { kind: "approval", id: legacy.confirmation.id } as const;
    waiting = await change(db, otherRunning, { operation: "wait", reason: "payment", evidence: legacyEvidence });
    await db.execute(
      `UPDATE platform_pending_confirmations SET status = 'completed', completed_at = $2, updated_at = $2,
         confirmation_event_id = 'synthetic-legacy-event', confirmation_digest = 'synthetic' WHERE id = $1`,
      [legacyEvidence.id, afterDeadline],
    );
    await assert.rejects(change(db, waiting, { operation: "continue", evidence: legacyEvidence }, randomUUID(), afterDeadline),
      { code: "invalid" }, "a legacy row without a claim must have completed before expiry");
    await db.execute("UPDATE platform_pending_confirmations SET status = 'rejected' WHERE id = $1", [legacyEvidence.id]);
    const decline = { kind: "approval_declined", id: legacyEvidence.id } as const;
    await assert.rejects(change(db, waiting, { operation: "continue", evidence: legacyEvidence }, randomUUID(), afterDeadline), { code: "invalid" });
    running = await change(db, waiting, { operation: "approval_declined", evidence: decline }, randomUUID(), afterDeadline);
    assert.deepEqual((await getNeoTaskHistory(db, owner, otherTask.id))[0].evidence, decline);
    for (const reason of ["vendor", "scheduled", "operator"] as const) {
      waiting = await change(db, running, { operation: "wait", reason }, randomUUID(), afterDeadline);
      const incorrect: { kind: "wait_timeout"; id: string } = { kind: "wait_timeout", id: (await fact(db, otherTask.id, "wait_timeout", afterDeadline, randomUUID(), { waitVersion: waiting.version - 1 })).id };
      await assert.rejects(change(db, waiting, { operation: "wait_timeout", evidence: incorrect }, randomUUID(), afterDeadline), { code: "invalid" });
      const timeout = { kind: "wait_timeout", id: (await fact(db, otherTask.id, "wait_timeout", afterDeadline)).id } as const;
      await assert.rejects(change(db, waiting, { operation: "continue", evidence: timeout }, randomUUID(), afterDeadline), { code: "invalid" });
      running = await change(db, waiting, { operation: "wait_timeout", evidence: timeout }, randomUUID(), afterDeadline);
      assert.equal((await getNeoTaskHistory(db, owner, otherTask.id))[0].operation, "wait_timeout");
    }
  });
});

test("expiry waits only for a completion that can settle, and ended children expose unknown effects", async () => {
  await withDb(async (db) => {
    const root = await createNeoTask(db, owner, { ...parent, deadlineAt, requestId: "expiry-root" }, now);
    const child = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "expiry-child" }, now);
    const activeRoot = await change(db, root, { operation: "start" });
    const activeChild = await change(db, child, { operation: "start" });
    const late = await fact(db, child.id, "completion", beforeDeadline, randomUUID(), { receivedAt: afterDeadline });
    await assert.rejects(change(db, activeChild, { operation: "complete", evidence: late }, randomUUID(), afterDeadline),
      { code: "invalid" }, "an ancestor deadline uses the receipt time");
    const timely = await fact(db, child.id, "completion", beforeDeadline);
    await assert.rejects(change(db, activeRoot, { operation: "expire" }, randomUUID(), deadlineAt), { code: "invalid" });
    await change(db, activeChild, { operation: "complete", evidence: timely }, randomUUID(), deadlineAt);
    assert.equal((await change(db, activeRoot, { operation: "expire" }, randomUUID(), deadlineAt)).state, "completed");

    const blockedRoot = await createNeoTask(db, owner, { ...parent, deadlineAt, requestId: "unknown-expiry-root" }, now);
    const blockedChild = await createNeoTask(db, owner, { ...leaf, parentId: blockedRoot.id, deadlineAt, requestId: "unknown-expiry-child" }, now);
    const blocked = await change(db, blockedRoot, { operation: "start" });
    const blockedRunning = await change(db, blockedChild, { operation: "start" });
    const ready = await fact(db, blockedChild.id, "completion", beforeDeadline);
    await assert.rejects(change(db, blockedRunning, { operation: "expire" }, randomUUID(), deadlineAt), { code: "invalid" });
    await fact(db, blockedChild.id, "effect_unknown", beforeDeadline);
    await assert.rejects(change(db, blockedRunning, { operation: "complete", evidence: ready }, randomUUID(), deadlineAt),
      { code: "invalid" }, "an open effect blocks direct completion");
    const compensation = await fact(db, blockedChild.id, "compensation", beforeDeadline);
    await assert.rejects(change(db, blockedRunning, { operation: "compensate", evidence: compensation }, randomUUID(), deadlineAt),
      { code: "invalid" }, "an open effect blocks compensation");
    await assert.rejects(change(db, blocked, { operation: "expire" }, randomUUID(), beforeDeadline), { code: "invalid" });
    assert.equal((await change(db, blocked, { operation: "expire" }, randomUUID(), deadlineAt)).state, "expired", "exact deadline permits expiry");
    assert.equal((await getNeoTask(db, owner, blockedChild.id)).state, "expired");
    assert.equal((await getNeoTask(db, owner, blockedRoot.id)).hasUnresolvedEffect, true);
  });
});

test("the database clock caps receipt skew and parent deadline decisions stay strict", async () => {
  await withDb(async (db) => {
    const root = await createNeoTask(db, owner, { ...parent, deadlineAt: afterDeadline, requestId: "strict-parent" }, now);
    const child = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "strict-child" }, now);
    const activeRoot = await change(db, root, { operation: "start" });
    const activeChild = await change(db, child, { operation: "start" });
    const insert = (id: string, seconds: number) => db.execute(
      `INSERT INTO neo_task_evidence (task_id, id, kind, execution_epoch, received_at, ancestor_epochs)
       VALUES ($1, $2, 'completion', 1, clock_timestamp() + $3 * interval '1 second', neo_task_ancestor_epochs($4))`,
      [child.id, id, seconds, root.id],
    );
    await insert("ordinary-clock-skew", 1);
    assert.equal((await db.queryOne<{ clamped: boolean }>(
      "SELECT received_at <= clock_timestamp() AND occurred_at = received_at AS clamped FROM neo_task_evidence WHERE id = 'ordinary-clock-skew'",
    ))?.clamped, true, "receipt skew is clamped by the database");
    await assert.rejects(insert("future-receipt", 6), /receipt time is ahead/);

    await change(db, activeChild, { operation: "complete", evidence: await fact(db, child.id, "completion", deadlineAt) }, randomUUID(), deadlineAt);
    const edited = await change(db, activeRoot, { operation: "edit", details: { ...parent, deadlineAt } }, randomUUID(), beforeDeadline);
    assert.equal((await change(db, edited, { operation: "expire" }, randomUUID(), deadlineAt)).state, "expired",
      "parent completion at the exact deadline loses");
    const active = await createNeoTask(db, owner, { ...parent, requestId: "ancestor-state" }, now);
    const branch = await createNeoTask(db, owner, { ...parent, parentId: active.id, requestId: "branch-state" }, now);
    await change(db, active, { operation: "pause" });
    await assert.rejects(createNeoTask(db, owner, { ...leaf, parentId: branch.id, requestId: "paused-ancestor" }, now),
      { code: "invalid" }, "grandparent state vetoes attachment under a live direct parent");

    const lateRoot = await createNeoTask(db, owner, { ...parent, deadlineAt, requestId: "late-root" }, now);
    const success = await createNeoTask(db, owner, { ...leaf, parentId: lateRoot.id, requestId: "late-success" }, now);
    const unsettled = await createNeoTask(db, owner, { ...leaf, parentId: lateRoot.id, requestId: "late-unknown" }, now);
    const lateActive = await change(db, lateRoot, { operation: "start" });
    const successActive = await change(db, success, { operation: "start" });
    const unsettledActive = await change(db, unsettled, { operation: "start" });
    await change(db, successActive, { operation: "complete", evidence: await fact(db, success.id, "completion") });
    await fact(db, unsettled.id, "effect_unknown");
    await change(db, unsettledActive, { operation: "cancel" });
    await assert.rejects(change(db, lateActive, { operation: "complete" }), { code: "invalid" });
    assert.equal((await change(db, lateActive, { operation: "expire" }, randomUUID(), afterDeadline)).state, "expired",
      "an unknown effect in an ended child still prevents late parent completion");
  });
});

test("workspace recovery survives lost membership but new task work still needs authority", async () => {
  await withDb(async (db) => {
    const lead = await createUser(db, { phoneNumber: "+2348019600003", roles: ["merchant_owner"] });
    const member = await createUser(db, { phoneNumber: "+2348019600004", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: lead.id, name: "Synthetic Recovery Workspace", environment: "test" });
    await db.execute(
      `INSERT INTO neo_workspace_members (id, workspace_id, user_id, role_id, status, joined_at, updated_at)
       SELECT 'recovery-member', $1, $2, id, 'active', $3, $3 FROM neo_workspace_roles WHERE workspace_id = $1 AND key = 'reviewer'`,
      [workspace.id, member.id, now],
    );
    await db.execute("INSERT INTO neo_workspace_member_scopes VALUES ('recovery-member', 'workspace', $1)", [workspace.id]);
    const actor = { kind: "workspace" as const, workspaceId: workspace.id, actorUserId: member.id };
    const payload = { ...leaf, purpose: "synthetic.recovery", deadlineAt, requestId: "recovery-task" };
    await assert.rejects(createNeoTask(db, actor, payload, now), { code: "forbidden" }, "a read-only member cannot write");
    await db.execute(`UPDATE neo_workspace_members SET role_id = (SELECT id FROM neo_workspace_roles
      WHERE workspace_id = $1 AND key = 'administrator') WHERE id = 'recovery-member'`, [workspace.id]);
    const task = await createNeoTask(db, actor, payload, now);
    const running = await change(db, task, { operation: "start" });
    const completion = await fact(db, task.id, "completion");
    await db.execute("UPDATE neo_workspace_members SET status = 'revoked' WHERE id = 'recovery-member'");
    await assert.rejects(change(db, running, { operation: "wait", reason: "scheduled" }), { code: "forbidden" });
    const unknown = await fact(db, task.id, "effect_unknown");
    const recovering = await change(db, running, { operation: "reconcile", evidence: unknown });
    const resolved = await change(db, recovering, { operation: "resolve", evidence: await fact(db, task.id, "effect_resolved") });
    await assert.rejects(change(db, resolved, { operation: "complete", evidence: completion }), { code: "forbidden" });
    assert.equal((await change(db, resolved, { operation: "expire" }, randomUUID(), deadlineAt)).state, "expired",
      "an inactive workspace member cannot settle completion and does not jam expiry");

    const personal = await createNeoTask(db, owner, { ...leaf, requestId: "inactive-owner" }, now);
    const canonical = (await resolveCanonicalParticipant(db, owner.context))!;
    await db.execute("UPDATE users SET identity_state = 'suspended' WHERE id = $1", [canonical.userId]);
    await assert.rejects(change(db, personal, { operation: "start" }), { code: "forbidden" },
      "the worker cannot start work for an inactive participant");
  });
});

test("privacy fulfilment refuses completion if task rows survive deletion", async () => {
  await withDb(async (db) => {
    const task = await createNeoTask(db, owner, { ...leaf, requestId: "retained-by-fault" }, now);
    const canonical = (await resolveCanonicalParticipant(db, owner.context))!;
    const admin = await createUser(db, { phoneNumber: "+2348019600005", roles: ["ops_admin"] });
    const { request } = await createPrivacyDeletionRequest(db, { userId: canonical.userId, phoneNumber: canonical.canonicalPhone });
    await db.execute(`
      CREATE FUNCTION synthetic_retain_task() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
      CREATE TRIGGER synthetic_retain_task BEFORE DELETE ON neo_tasks FOR EACH ROW EXECUTE FUNCTION synthetic_retain_task();
    `);
    const reviewed = await reviewPrivacyRequest(db, { actor: { actorId: admin.id, actorType: "admin" }, requestId: request.id,
      notes: "Synthetic review with a retained task row.", status: "completed", now });
    assert.equal(reviewed.status, "fulfilment_blocked");
    const inventory = await db.queryOne<{ status: string; reason_code: string }>(
      "SELECT status, reason_code FROM privacy_fulfilment_tasks WHERE privacy_request_id = $1 AND subject_reference = $2",
      [request.id, `neo-tasks:${canonical.userId}`],
    );
    assert.deepEqual(inventory, { status: "blocked", reason_code: "postcondition_failed" }, "retained tasks fail the erasure postcondition");
    assert.ok(await db.queryOne("SELECT id FROM neo_tasks WHERE id = $1", [task.id]));
  });
});

test("a held erased success cannot satisfy a new prerequisite, readiness or completion", async () => {
  await withDb(async (db) => {
    const homes = participant(owner.context.phoneNumber, "homes");
    const canonical = (await resolveCanonicalParticipant(db, homes.context))!;
    const root = await createNeoTask(db, owner, { ...parent, requestId: "retained-root" }, now);
    const child = await createNeoTask(db, homes, { ...leaf, parentId: root.id, requestId: "retained-proof" }, now);
    const dependent = await createNeoTask(db, owner, {
      ...leaf, parentId: root.id, prerequisites: [child.id], requestId: "retained-dependent",
    }, now);
    const rootRunning = await change(db, root, { operation: "start" });
    const childRunning = await change(db, child, { operation: "start" });
    await change(db, childRunning, { operation: "complete", evidence: await fact(db, child.id, "completion") });
    const secondRoot = await createNeoTask(db, owner, { ...parent, requestId: "retained-effect-root" }, now);
    const retainedEffect = await createNeoTask(db, homes, { ...leaf, parentId: secondRoot.id, requestId: "retained-effect" }, now);
    const visibleChild = await createNeoTask(db, owner, { ...leaf, parentId: secondRoot.id, requestId: "visible-success" }, now);
    const secondRunning = await change(db, secondRoot, { operation: "start" });
    const visibleRunning = await change(db, visibleChild, { operation: "start" });
    await change(db, visibleRunning, { operation: "complete", evidence: await fact(db, visibleChild.id, "completion") });
    const effectRunning = await change(db, retainedEffect, { operation: "start" });
    await change(db, effectRunning, { operation: "reconcile", evidence: await fact(db, retainedEffect.id, "effect_unknown") });
    assert.equal((await getNeoTask(db, owner, secondRoot.id)).hasUnresolvedEffect, true);
    const { request } = await createPrivacyDeletionRequest(db, { userId: canonical.userId, phoneNumber: canonical.canonicalPhone });
    const admin = await createUser(db, { phoneNumber: "+2348019600005", roles: ["ops_admin"] });
    await applyPrivacyLegalHold(db, {
      requestId: request.id, category: "conversation_records", scopeReference: `neo-tasks:${canonical.userId}`,
      legalBasis: "Synthetic legal obligation", notes: "Synthetic held completed prerequisite",
      actor: { actorType: "admin", actorId: admin.id }, now,
    });
    await deleteHomesParticipantData(db, {
      tenantId: "neo-homes", participantId: canonical.participantId!, actorId: "synthetic-homes-erasure",
      sourceEventId: "synthetic-r5-held", traceId: "synthetic-r5-held", now,
      authority: await homesErasureAuthority(db, "neo-homes", canonical.participantId!),
    });
    assert.deepEqual(await db.queryOne("SELECT state FROM neo_tasks WHERE id = $1", [child.id]), { state: "completed" });
    await assert.rejects(getNeoTask(db, owner, child.id), { code: "not_found" });
    await assert.rejects(createNeoTask(db, owner, {
      ...leaf, parentId: root.id, prerequisites: [child.id], requestId: "erased-prerequisite",
    }, now), { code: "invalid" }, "held erased prerequisite cannot attach");
    assert.deepEqual(await db.queryOne(
      "SELECT neo_task_predecessors_available(task, $2) AS ready FROM neo_tasks task WHERE id = $1", [dependent.id, now],
    ), { ready: false }, "held erased prerequisite cannot make work ready");
    await assert.rejects(change(db, rootRunning, { operation: "complete" }), { code: "invalid" },
      "held erased child cannot count as success");
    assert.deepEqual(await db.queryOne("SELECT state FROM neo_tasks WHERE id = $1", [retainedEffect.id]), { state: "cancelled" });
    assert.equal((await getNeoTask(db, owner, secondRoot.id)).hasUnresolvedEffect, false);
    assert.equal((await change(db, secondRunning, { operation: "complete" })).state, "completed",
      "a held erased effect cannot veto independently proved success");
  });
});

test("ancestor pause fences child receipts and expiry while late reconciliation can settle", async () => {
  await withDb(async (db) => {
    const root = await createNeoTask(db, owner, { ...parent, deadlineAt, requestId: "fenced-root" }, now);
    const child = await createNeoTask(db, owner, { ...leaf, parentId: root.id, deadlineAt, requestId: "fenced-child" }, now);
    const effect = await createNeoTask(db, owner, { ...leaf, parentId: root.id, requestId: "fenced-effect" }, now);
    let activeRoot = await change(db, root, { operation: "start" });
    const activeChild = await change(db, child, { operation: "start" });
    const activeEffect = await change(db, effect, { operation: "start" });
    const fence = (await getNeoTask(db, owner, child.id)).ancestorEpochs;
    const completion = await fact(db, child.id, "completion", beforeDeadline);
    const unknown = await fact(db, effect.id, "effect_unknown", beforeDeadline);
    activeRoot = await change(db, await change(db, activeRoot, { operation: "pause" }), { operation: "resume" });
    const settlement = { taskId: child.id, expectedVersion: activeChild.version, action: { operation: "complete", evidence: completion } as const,
      requestId: "old-receipt" };
    await assert.rejects(settleNeoTask(db, { ...settlement, expectedAncestorEpochs: undefined! }, afterDeadline),
      { code: "invalid", message: "Worker settlement requires the task ancestor fence." });
    await assert.rejects(settleNeoTask(db, { ...settlement, expectedAncestorEpochs: fence }, afterDeadline), { code: "stale" });
    await assert.rejects(change(db, activeChild, settlement.action, randomUUID(), afterDeadline), { code: "invalid" },
      "a fresh worker fence cannot re-authorize a stale receipt");
    const reconciling = await change(db, activeEffect, { operation: "reconcile", evidence: unknown }, randomUUID(), afterDeadline);
    const resolution = await fact(db, effect.id, "effect_resolved", afterDeadline, randomUUID(), { ancestorEpochs: fence });
    assert.equal((await change(db, reconciling, { operation: "resolve", evidence: resolution }, randomUUID(), afterDeadline)).state, "running");
    assert.equal((await change(db, activeRoot, { operation: "expire" }, randomUUID(), afterDeadline)).state, "expired",
      "an old receipt cannot hold its ancestor open");
  });
});

test("nested expiry converges on the same timely derived completion in either order", async () => {
  await withDb(async (db) => {
    for (const rootFirst of [false, true]) {
      const root = await createNeoTask(db, owner, { ...parent, deadlineAt, requestId: `nested-root-${rootFirst}` }, now);
      const middle = await createNeoTask(db, owner, { ...parent, deadlineAt, parentId: root.id, requestId: `nested-middle-${rootFirst}` }, now);
      const child = await createNeoTask(db, owner, { ...leaf, parentId: middle.id, requestId: `nested-leaf-${rootFirst}` }, now);
      const activeRoot = await change(db, root, { operation: "start" });
      const activeMiddle = await change(db, middle, { operation: "start" });
      const activeChild = await change(db, child, { operation: "start" });
      await change(db, activeChild, { operation: "complete", evidence: await fact(db, child.id, "completion", beforeDeadline) });
      if (rootFirst) await assert.rejects(change(db, activeRoot, { operation: "expire" }, randomUUID(), afterDeadline),
        { code: "invalid", message: "Settle timely task completion before retrying expiry" });
      assert.equal((await change(db, activeMiddle, { operation: "expire" }, randomUUID(), afterDeadline)).state, "completed");
      assert.equal((await change(db, activeRoot, { operation: "expire" }, randomUUID(), afterDeadline)).state, "completed");
      assert.equal((await getNeoTaskHistory(db, owner, root.id))[0].occurredAt, beforeDeadline);
    }
  });
});

test("approval silence times out its own confirmation and stays distinct from a decline", async () => {
  await withDb(async (db) => {
    const task = await createNeoTask(db, owner, { ...leaf, requestId: "unanswered-approval" }, now);
    const running = await change(db, task, { operation: "start" });
    const participant = (await resolveCanonicalParticipant(db, owner.context))!;
    const registration = {
      schemaVersion: "neo-domain-confirmation-registration-v1", domain: "neo-task",
      actionContractVersion: "synthetic-action-v1",
      codecs: { payment: { payloadSchemaVersion: "synthetic-approval-v1", validate: (_payload: { taskEpoch: number }) => {} } },
    } as const;
    const binding = { tenantId: "neo", actorId: participant.userId, subjectId: task.id, sessionId: `neo-task:${task.id}` };
    const createApproval = (at: string, expiresAt: string) => createDomainConfirmation(db, registration, {
      ...binding, actionType: "payment", subjectType: "neo_task", payload: { taskEpoch: running.epoch },
      displayedSummary: "Synthetic wait", idempotencyKey: randomUUID(), now: at, expiresAt,
    });
    const superseded = await createApproval(now, deadlineAt);
    const pending = await createApproval(now, deadlineAt);
    const waiting = await change(db, running, {
      operation: "wait", reason: "payment", evidence: { kind: "approval", id: pending.confirmation.id },
    });
    const timeout = { kind: "approval_timeout", id: pending.confirmation.id } as const;
    await assert.rejects(change(db, waiting, { operation: "approval_timeout", evidence: timeout }), { code: "invalid" });
    await assert.rejects(change(db, waiting, {
      operation: "approval_timeout", evidence: { ...timeout, id: superseded.confirmation.id },
    }, randomUUID(), afterDeadline), { code: "invalid" });
    await assert.rejects(change(db, waiting, { operation: "continue", evidence: { kind: "approval", id: timeout.id } },
      randomUUID(), afterDeadline), { code: "invalid" });
    const back = await change(db, waiting, { operation: "approval_timeout", evidence: timeout }, randomUUID(), afterDeadline);
    assert.equal(back.state, "running");
    assert.deepEqual(await db.queryOne("SELECT status, claimed_at FROM platform_pending_confirmations WHERE id = $1", [timeout.id]),
      { status: "expired", claimed_at: null });
    const [history] = await getNeoTaskHistory(db, owner, task.id);
    assert.equal(history.operation, "approval_timeout");
    assert.equal(history.occurredAt, deadlineAt);
    assert.deepEqual(history.evidence, timeout);
    await assert.rejects(claimDomainConfirmation(db, registration, {
      ...binding, token: pending.token, confirmationEventId: "synthetic-late-reply", now: afterDeadline,
    }), { code: "not_open" });

    const expiredByClaim = await createApproval(afterDeadline, "2026-12-22T12:02:00.000Z");
    const waitingAgain = await change(db, back, {
      operation: "wait", reason: "payment", evidence: { kind: "approval", id: expiredByClaim.confirmation.id },
    }, randomUUID(), afterDeadline);
    await assert.rejects(claimDomainConfirmation(db, registration, {
      ...binding, token: expiredByClaim.token, confirmationEventId: "synthetic-late-again", now: "2026-12-22T12:03:00.000Z",
    }), { code: "expired" });
    await assert.rejects(change(db, waitingAgain, {
      operation: "approval_declined", evidence: { kind: "approval_declined", id: expiredByClaim.confirmation.id },
    }, randomUUID(), "2026-12-22T12:04:00.000Z"), { code: "invalid" });
    assert.equal((await change(db, waitingAgain, {
      operation: "approval_timeout", evidence: { kind: "approval_timeout", id: expiredByClaim.confirmation.id },
    }, randomUUID(), "2026-12-22T12:04:00.000Z")).state, "running");
  });
});

test("mixed task deadlines recover the same branch in either expiry order", async () => {
  await withDb(async (db) => {
    const successAt = "2026-12-22T11:50:00.000Z";
    const earlyAt = "2026-12-22T11:55:00.000Z";
    const unrelated = await createNeoTask(db, other, { ...leaf, deadlineAt: earlyAt, requestId: "other-graph" }, now);
    for (const fixture of ["mixed", "equal", "dependency", "no-success"] as const) {
      const outcomes = [];
      for (const rootFirst of [false, true]) {
        const key = `${fixture}-${rootFirst}`;
        const root = await createNeoTask(db, owner, { ...parent, deadlineAt, requestId: `root-${key}` }, now);
        const middle = await createNeoTask(db, owner, { ...parent, deadlineAt, parentId: root.id, requestId: `middle-${key}` }, now);
        const quick = await createNeoTask(db, owner, {
          ...leaf, parentId: middle.id, deadlineAt: fixture === "equal" ? deadlineAt : earlyAt, requestId: `quick-${key}`,
        }, now);
        const success = await createNeoTask(db, owner, { ...leaf, parentId: middle.id, requestId: `success-${key}` }, now);
        const dependent = fixture === "dependency" ? await createNeoTask(db, owner, {
          ...leaf, parentId: middle.id, prerequisites: [quick.id], requestId: `dependent-${key}`,
        }, now) : undefined;
        const activeRoot = await change(db, root, { operation: "start" });
        const activeMiddle = await change(db, middle, { operation: "start" });
        if (fixture === "no-success") {
          await change(db, success, { operation: "cancel" });
        } else {
          const activeSuccess = await change(db, success, { operation: "start" });
          await change(db, activeSuccess, { operation: "complete", evidence: await fact(db, success.id, "completion", successAt) });
        }

        if (!rootFirst) {
          await change(db, quick, { operation: "expire" }, randomUUID(), afterDeadline);
          await change(db, activeMiddle, { operation: "expire" }, randomUUID(), afterDeadline);
        }
        await change(db, activeRoot, { operation: "expire" }, randomUUID(), afterDeadline);
        const outcome = [];
        for (const item of [root, middle, quick, ...(dependent ? [dependent] : [])]) {
          const [event] = await getNeoTaskHistory(db, owner, item.id);
          outcome.push([event.state, event.occurredAt]);
        }
        outcomes.push(outcome);
      }

      const winning = fixture === "mixed" || fixture === "dependency";
      const expected = [
        [winning ? "completed" : "expired", winning ? earlyAt : deadlineAt],
        [winning ? "completed" : "expired", winning ? earlyAt : deadlineAt],
        ["expired", fixture === "equal" ? deadlineAt : earlyAt],
        ...(fixture === "dependency" ? [["cancelled", earlyAt]] : []),
      ];
      assert.deepEqual(outcomes, [expected, expected], `both expiry orders must agree in ${fixture}`);
    }
    assert.equal((await getNeoTask(db, other, unrelated.id)).state, "created");
  });
});
