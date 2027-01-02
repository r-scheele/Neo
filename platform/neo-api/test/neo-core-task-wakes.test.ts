import "./support/block-network";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createUser } from "../src/commerce/commerce";
import { deleteHomesParticipantData } from "../src/homes/homes-privacy";
import { createAppServer } from "../src/entry/dev-server";
import { changeNeoWorkspaceMemberRole } from "../src/neo-core/membership";
import { createNeoTask, getNeoTask, settleNeoTask, transitionNeoTask, type NeoTaskActor } from "../src/neo-core/tasks";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { erasePersonalNeoTasks, stopPersonalNeoTasks } from "../src/neo-core/task-privacy";
import {
  createNeoTaskWakeSignalIngress, getNeoTaskWake, neoTaskWakeOutbox, saveNeoTaskWake, sweepNeoTaskWakes,
} from "../src/neo-core/task-wakes";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import {
  claimNextOutboxCommand, enqueueOutboxCommand, getOutboxCommand, NEO_SCHEDULED_COMMAND, NEO_TASK_WAKE_COMMAND,
  replayOutboxCommand, runDurableWorkerOnce,
} from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant, withCanonicalParticipantLock } from "../src/shared/identity";
import { claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation } from "../src/shared/platform/domain-confirmation";
import { applyPrivacyLegalHold, createPrivacyDeletionRequest } from "../src/shared/privacy";
import { homesErasureAuthority } from "./homes-erasure-fixture";

const start = "2025-06-02T07:00:00.000Z";
const monday = "2025-06-02T08:00:00.000Z";
const deadline = "2025-06-02T10:00:00.000Z";
const late = "2025-06-02T10:01:00.000Z";
const route = { routeId: "synthetic-commerce", tenantId: "neo", domain: "commerce" } as const;
const phone = "+2348019700001";
const actor = { kind: "participant", context: canonicalEntryFromVerifiedRoute(route, phone)! } as const;
const other = { kind: "participant", context: canonicalEntryFromVerifiedRoute(route, "+2348019700002")! } as const;
const handlers = {
  inbox: () => assert.fail("Unexpected inbox work"),
  outbox: () => assert.fail("Task wakes must stay in the local worker"),
  taskWakeOutbox: neoTaskWakeOutbox,
};

async function withDb(check: (db: AppDatabase, schema: string) => Promise<void>) {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    await check(db, schema);
  } finally {
    await db.close();
  }
}

type Task = Awaited<ReturnType<typeof createNeoTask>>;
type WorkerAction = Parameters<typeof settleNeoTask>[1]["action"];
type Rule = Parameters<typeof saveNeoTaskWake>[2]["rule"];
type VerifiedSignal = Exclude<Awaited<ReturnType<Parameters<typeof createNeoTaskWakeSignalIngress>[0]>>, undefined>;

async function change(db: AppDatabase, task: Task, action: WorkerAction, now = start, owner: NeoTaskActor = actor) {
  const { ancestorEpochs } = await getNeoTask(db, owner, task.id);
  return settleNeoTask(db, { taskId: task.id, expectedVersion: task.version,
    expectedAncestorEpochs: ancestorEpochs, requestId: randomUUID(), action }, now);
}

async function task(db: AppDatabase, options: { root?: boolean; parentId?: string; deadlineAt?: string; wait?: "scheduled" | "vendor"; owner?: NeoTaskActor } = {}) {
  const owner = options.owner ?? actor;
  let result = await createNeoTask(db, owner, {
    requestId: randomUUID(), purpose: owner.kind === "workspace" ? "synthetic.wake" : "Synthetic reminder",
    definition: { version: 1, completion: options.root ? { kind: "settled_children", minSuccessful: 1 } : { kind: "verified_fact" } },
    parentId: options.parentId, deadlineAt: options.deadlineAt,
  }, start);
  result = await change(db, result, { operation: "start" }, start, owner);
  return options.wait ? change(db, result, { operation: "wait", reason: options.wait }, start, owner) : result;
}

function save(db: AppDatabase, target: Task, rule: Rule, at = start, expectedRevision = 0) {
  return saveNeoTaskWake(db, actor, { taskId: target.id, expectedTaskVersion: target.version, expectedRevision, rule }, at);
}

function worker(db: AppDatabase, now: string) {
  return runDurableWorkerOnce(db, handlers, { now, workerId: "task-wake-test" });
}

function registration(sourceId: string) {
  return { kind: "event", reason: "vendor", purpose: "vendor_reply", sourceId, deadlineAt: deadline } as const;
}

async function stamped(db: AppDatabase, target: Task, rule: ReturnType<typeof registration>, saved: Awaited<ReturnType<typeof save>>, receivedAt: string) {
  const owner = await db.queryOne<{ owner_key: string; origin_tenant_id: string }>(
    "SELECT owner_key, origin_tenant_id FROM neo_tasks WHERE id = $1", [target.id],
  );
  return { ...rule, eventId: randomUUID(), taskId: target.id,
    ownerKey: owner!.owner_key, tenantId: owner!.origin_tenant_id, receivedAt,
    registrationId: saved.id, revision: saved.revision, registrationVersion: saved.registrationVersion };
}

function signalIngress() {
  const verified = new WeakSet<object>();
  const ingress = createNeoTaskWakeSignalIngress(async (input) => input !== null && typeof input === "object" && verified.has(input)
    ? input as VerifiedSignal : undefined);
  return { ingress, issue: (event: VerifiedSignal) => {
    const proof = Object.freeze({ ...event });
    verified.add(proof);
    return proof;
  } };
}

test("due timer is atomic with its outbox, only one sweep wins, and a fresh process reclaims a lost lease", async () => {
  await withDb(async (db, schema) => {
    const target = await task(db, { wait: "scheduled" });
    const schedule = { kind: "scheduled", local: "2025-06-02T09:00" } as const;
    assert.equal((await save(db, target, schedule)).nextDueAt, monday);
    assert.deepEqual(await sweepNeoTaskWakes(db, start), { queued: 0, failures: 0 });

    await db.execute(`CREATE FUNCTION test_break_wake() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.command_type = 'neo_task_wake' THEN RAISE EXCEPTION 'Synthetic rollback'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER test_break_wake BEFORE INSERT ON outbox_commands FOR EACH ROW EXECUTE FUNCTION test_break_wake();`);
    assert.deepEqual(await sweepNeoTaskWakes(db, monday), { queued: 0, failures: 1 });
    assert.equal(await db.queryOne("SELECT id FROM neo_task_wake_occurrences"), undefined);
    assert.equal((await getNeoTaskWake(db, actor, target.id))?.nextDueAt, monday);
    await db.execute("DROP TRIGGER test_break_wake ON outbox_commands; DROP FUNCTION test_break_wake();");

    const peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    try {
      const sweeps = await Promise.all([sweepNeoTaskWakes(db, monday), sweepNeoTaskWakes(peer, monday)]);
      assert.equal(sweeps.reduce((total, item) => total + item.queued, 0), 1);
      assert.ok(sweeps.every(({ failures }) => failures === 0));
    } finally { await peer.close(); }
    assert.equal(await claimNextOutboxCommand(db, "wrong-worker", { now: monday }), undefined);

    const freshProcess = (body: string) => {
      const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
        import assert from "node:assert/strict";
        import * as dbModule from "./src/shared/db.ts";
        import * as queue from "./src/shared/durable-queue.ts";
        import * as wakes from "./src/neo-core/task-wakes.ts";
        const db = dbModule.openDatabase(dbModule.testPostgresDatabaseUrl(), {
          schema: process.env.NEO_WAKE_TEST_SCHEMA, dropSchemaOnClose: false,
        });
        try { ${body} } finally { await db.close(); }
      `], { encoding: "utf8", timeout: 15_000,
        env: { ...process.env, NEO_WAKE_TEST_SCHEMA: schema } });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    };
    freshProcess(`const old = await queue.claimNextOutboxCommand(db, "process-restart", {
          now: "${monday}", leaseMs: 1, includeTaskWakes: true });
        assert.equal(old?.commandType, "neo_task_wake");`);
    assert.equal((await getNeoTask(db, actor, target.id)).state, "waiting_timer");
    freshProcess(`const result = await queue.runDurableWorkerOnce(db, {
          inbox: () => assert.fail(), outbox: () => assert.fail(), taskWakeOutbox: wakes.neoTaskWakeOutbox,
        }, { workerId: "process-restart", now: "2025-06-02T08:00:01.000Z" });
        assert.equal(result.outbox?.status, "completed");
        assert.equal(result.outbox?.attempts, 2);`);
    assert.equal((await getNeoTask(db, actor, target.id)).state, "running");
    assert.equal((await getNeoTaskWake(db, actor, target.id))?.lastOutcome, "ready");
    assert.equal((await db.query("SELECT id FROM neo_task_wake_occurrences")).length, 1);
    assert.equal((await db.query("SELECT id FROM neo_task_evidence WHERE kind = 'timer'")).length, 1);
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 0);
  });
});

test("revision, pause, resume, cancel, and a hard deadline fence obsolete queued wakes", async () => {
  await withDb(async (db) => {
    let target = await task(db);
    const immediate = { kind: "immediate" } as const;
    await save(db, target, immediate);
    await sweepNeoTaskWakes(db, start);
    const duplicate = await save(db, target, immediate, monday);
    assert.equal(duplicate.revision, 1);
    assert.equal(duplicate.nextDueAt, undefined);

    await assert.rejects(getNeoTaskWake(db, other, target.id), /Task not found/);
    const oneOff = { kind: "one_off", at: monday } as const;
    const edited = await save(db, target, oneOff, start, 1);
    assert.equal(edited.revision, 2);
    assert.deepEqual((await worker(db, start)).outbox?.response, { outcome: "fenced" });
    await sweepNeoTaskWakes(db, monday);
    target = await transitionNeoTask(db, actor, { taskId: target.id, requestId: randomUUID(),
      expectedVersion: target.version, action: { operation: "pause" } }, monday);
    assert.equal((await getNeoTaskWake(db, actor, target.id))?.paused, true);
    assert.deepEqual((await worker(db, monday)).outbox?.response, { outcome: "fenced" });
    target = await transitionNeoTask(db, actor, { taskId: target.id, requestId: randomUUID(),
      expectedVersion: target.version, action: { operation: "resume" } }, monday);
    assert.equal((await getNeoTaskWake(db, actor, target.id))?.status, "exhausted");

    await save(db, target, { kind: "one_off", at: deadline }, monday, 2);
    await sweepNeoTaskWakes(db, deadline);
    await transitionNeoTask(db, actor, { taskId: target.id, requestId: randomUUID(),
      expectedVersion: target.version, action: { operation: "cancel" } }, deadline);
    assert.deepEqual((await worker(db, deadline)).outbox?.response, { outcome: "fenced" });

    const expiring = await task(db, { deadlineAt: deadline, wait: "scheduled" });
    await save(db, expiring, oneOff);
    await sweepNeoTaskWakes(db, monday);
    assert.deepEqual((await worker(db, late)).outbox?.response, { outcome: "expired" });
    assert.equal((await getNeoTask(db, actor, expiring.id)).state, "expired");

    const exhausted = await task(db, { deadlineAt: deadline });
    await save(db, exhausted, immediate);
    await sweepNeoTaskWakes(db, start);
    assert.deepEqual((await worker(db, start)).outbox?.response, { outcome: "ready" });
    assert.equal((await getNeoTaskWake(db, actor, exhausted.id, start))?.status, "exhausted");
    await sweepNeoTaskWakes(db, deadline);
    assert.deepEqual((await worker(db, deadline)).outbox?.response, { outcome: "expired" });
  });
});

test("bounded schedules coalesce or skip downtime and suppress nominal ticks during pause", async () => {
  await withDb(async (db) => {
    const rule = { kind: "daily", local: "2025-06-02T09:00", maxOccurrences: 5, endsAt: "2025-06-07T08:00:00Z" } as const;
    const coalesce = await task(db);
    const skip = await task(db);
    let paused = await task(db);
    await save(db, coalesce, rule);
    await save(db, skip, { ...rule, missed: "skip" });
    await save(db, paused, rule);
    paused = await transitionNeoTask(db, actor, { taskId: paused.id, requestId: randomUUID(),
      expectedVersion: paused.version, action: { operation: "pause" } }, start);
    const missed = "2025-06-04T09:30:00.000Z";
    assert.equal((await sweepNeoTaskWakes(db, missed)).queued, 1);
    assert.equal((await sweepNeoTaskWakes(db, missed)).queued, 0);
    const occurrence = await db.queryOne<{ due_at: Date; missed_count: number }>(
      "SELECT due_at, missed_count FROM neo_task_wake_occurrences",
    );
    assert.equal(occurrence?.due_at.toISOString(), "2025-06-04T08:00:00.000Z");
    assert.equal(occurrence?.missed_count, 2);
    assert.deepEqual((await worker(db, missed)).outbox?.response, { outcome: "ready" });
    assert.equal((await getNeoTaskWake(db, actor, skip.id))?.nextDueAt, "2025-06-05T08:00:00.000Z");

    await transitionNeoTask(db, actor, { taskId: paused.id, requestId: randomUUID(),
      expectedVersion: paused.version, action: { operation: "resume" } }, missed);
    assert.equal((await sweepNeoTaskWakes(db, missed)).queued, 0);
    assert.equal((await getNeoTaskWake(db, actor, paused.id))?.nextDueAt, "2025-06-05T08:00:00.000Z");

    // An outstanding occurrence holds one coalesced catch-up, even after multiple nominal ticks.
    const next = "2025-06-05T08:00:00.000Z";
    assert.equal((await sweepNeoTaskWakes(db, next)).queued, 3);
    const final = "2025-06-06T08:00:00.000Z";
    assert.equal((await sweepNeoTaskWakes(db, final)).queued, 0);
    for (let index = 0; index < 3; index++) await worker(db, final);
    assert.equal((await sweepNeoTaskWakes(db, final)).queued, 3);
    for (let index = 0; index < 3; index++) await worker(db, final);
    assert.equal((await getNeoTaskWake(db, actor, paused.id))?.status, "exhausted");
  });
});

test("two vendor waits survive a reconnect and arbitrate verified early, paused, duplicate and late receipts independently", async () => {
  await withDb(async (db, schema) => {
    const root = await task(db, { root: true });
    let first = await task(db, { parentId: root.id });
    let second = await task(db, { parentId: root.id, wait: "vendor" });
    const firstRule = registration("vendor-a");
    const secondRule = registration("vendor-b");
    const firstWake = await save(db, first, firstRule);
    const secondWake = await save(db, second, secondRule);
    const a = await stamped(db, first, firstRule, firstWake, monday);
    const b = await stamped(db, second, secondRule, secondWake, monday);
    const { ingress, issue } = signalIngress();

    assert.equal(await ingress(db, a), "refused");
    assert.equal(await ingress(db, issue({ ...a, tenantId: "neo-homes" })), "refused");
    assert.equal(await ingress(db, issue({ ...a, ownerKey: "participant:different" })), "refused");
    assert.equal(await ingress(db, issue({ ...a, sourceId: "vendor-b" })), "refused");
    assert.equal(await ingress(db, issue({ ...a, purpose: "user_reply" })), "refused");
    assert.equal(await ingress(db, issue({ ...a, registrationVersion: 99 })), "refused");
    assert.equal(await ingress(db, issue({ ...a, taskId: second.id })), "refused");
    assert.equal(await ingress(db, issue(a)), "accepted");
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 0);
    first = await change(db, first, { operation: "wait", reason: "vendor" }, monday);
    second = await transitionNeoTask(db, actor, { taskId: second.id, requestId: randomUUID(),
      expectedVersion: second.version, action: { operation: "pause" } }, monday);
    assert.equal(await ingress(db, issue({ ...b, receivedAt: deadline })), "late");
    assert.equal(await ingress(db, issue(b)), "accepted");
    assert.equal(await ingress(db, issue(a)), "duplicate");

    const restarted = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    try {
      assert.equal((await sweepNeoTaskWakes(restarted, monday)).queued, 1);
      assert.deepEqual((await worker(restarted, monday)).outbox?.response, { outcome: "signal" });
      assert.equal((await getNeoTask(restarted, actor, first.id)).state, "running");
      assert.equal((await getNeoTask(restarted, actor, second.id)).state, "paused");
      await transitionNeoTask(restarted, actor, { taskId: second.id, requestId: randomUUID(),
        expectedVersion: second.version, action: { operation: "resume" } }, monday);
      assert.equal((await sweepNeoTaskWakes(restarted, late)).queued, 1);
      assert.deepEqual((await worker(restarted, late)).outbox?.response, { outcome: "signal" });
      assert.equal((await getNeoTask(restarted, actor, second.id)).state, "running");
      assert.equal((await getNeoTask(restarted, actor, root.id)).state, "running");
      assert.equal(await ingress(restarted, issue({ ...b, eventId: randomUUID(), receivedAt: late })), "closed");
      const evidence = await restarted.query<{ task_id: string; occurred_at: Date }>(
        "SELECT task_id, occurred_at FROM neo_task_evidence WHERE kind = 'signal' ORDER BY task_id",
      );
      assert.deepEqual(new Set(evidence.map(({ task_id }) => task_id)), new Set([first.id, second.id]));
      assert.ok(evidence.every(({ occurred_at }) => occurred_at.toISOString() === monday));
    } finally { await restarted.close(); }
  });
});

test("an accepted receipt beats a queued timeout and a replaced wait cannot adopt an old signal", async () => {
  await withDb(async (db) => {
    const target = await task(db, { wait: "vendor" });
    const replaced = await task(db, { wait: "vendor" });
    const unanswered = await task(db, { wait: "vendor" });
    const vendorRule = registration("vendor-a");
    const wake = await save(db, target, vendorRule);
    const oldWake = await save(db, replaced, vendorRule);
    const unansweredWake = await save(db, unanswered, vendorRule);
    const { ingress, issue } = signalIngress();
    assert.equal(await ingress(db, issue(await stamped(db, replaced, vendorRule, oldWake, monday))), "accepted");
    await save(db, replaced, registration("vendor-b"), monday, 1);
    assert.equal(await ingress(db, issue(await stamped(db, replaced, vendorRule, oldWake, monday))), "refused");
    assert.equal(await ingress(db, issue(await stamped(db, unanswered, vendorRule, unansweredWake, late))), "late");
    assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 3);
    assert.equal(await ingress(db, issue(await stamped(db, target, vendorRule, wake, monday))), "accepted");
    const outcomes = [];
    for (let index = 0; index < 3; index++) outcomes.push((await worker(db, deadline)).outbox?.response);
    assert.equal(outcomes.filter((value) => (value as { outcome: string }).outcome === "signal").length, 1);
    assert.equal(outcomes.filter((value) => (value as { outcome: string }).outcome === "timeout").length, 2);
    assert.equal((await getNeoTaskWake(db, actor, target.id))?.lastOutcome, "signal");
    assert.equal((await getNeoTaskWake(db, actor, replaced.id))?.lastOutcome, "timeout");
  });
});

test("a timely child receipt is settled before its parent's hard deadline", async () => {
  await withDb(async (db) => {
    const root = await task(db, { root: true, deadlineAt: deadline });
    const child = await task(db, { parentId: root.id, wait: "vendor" });
    await save(db, root, { kind: "one_off", at: late });
    const rule = registration("vendor-a");
    const wake = await save(db, child, rule);
    const { ingress, issue } = signalIngress();
    assert.equal(await ingress(db, issue(await stamped(db, child, rule, wake, deadline))), "late");
    assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);
    assert.equal(await ingress(db, issue(await stamped(db, child, rule, wake, monday))), "accepted");
    await assert.rejects(change(db, root, { operation: "expire" }, deadline), /Settle timely task wake signal/);
    assert.deepEqual((await worker(db, deadline)).outbox?.status, "pending");
    assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);
    assert.deepEqual((await worker(db, deadline)).outbox?.response, { outcome: "signal" });
    assert.equal((await getNeoTask(db, actor, child.id)).state, "running");
    assert.equal((await getNeoTask(db, actor, root.id)).state, "running");
    assert.deepEqual((await worker(db, late)).outbox?.response, { outcome: "expired" });
    assert.equal((await getNeoTask(db, actor, root.id)).state, "expired");
  });
});

test("a new wait reason after resuming does not adopt the previous vendor reply", async () => {
  await withDb(async (db) => {
    let child = await task(db, { wait: "vendor" });
    const rule = registration("vendor-a");
    const wake = await save(db, child, rule);
    const { ingress, issue } = signalIngress();
    const event = await stamped(db, child, rule, wake, monday);
    assert.equal(await ingress(db, issue(event)), "accepted");
    child = await transitionNeoTask(db, actor, { taskId: child.id, requestId: randomUUID(),
      expectedVersion: child.version, action: { operation: "pause" } }, monday);
    child = await transitionNeoTask(db, actor, { taskId: child.id, requestId: randomUUID(),
      expectedVersion: child.version, action: { operation: "resume" } }, monday);
    await change(db, child, { operation: "wait", reason: "scheduled" }, monday);
    assert.equal((await getNeoTaskWake(db, actor, child.id, monday))?.status, "superseded");
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 0);
    assert.equal((await getNeoTask(db, actor, child.id)).state, "waiting_timer");
  });
});

test("migration 177 upgrades existing task data once and preserves adjacent migrations", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const previous = await mkdtemp(join(tmpdir(), "neo-task-wake-pre-177-"));
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  try {
    const migration = "177_neo_task_wakes.sql";
    const files = await readdir("db/migrations");
    for (const file of files.filter((name) => name.endsWith(".sql") && name !== migration
      // 214 alters the wake rules that 177 creates, so it waits with it.
      && name !== "214_neo_reminders.sql")) {
      await copyFile(join("db/migrations", file), join(previous, file));
    }
    await runMigrations(db, previous);
    assert.equal(await db.queryOne("SELECT id FROM schema_migrations WHERE id LIKE '177_%'"), undefined);
    const existing = await task(db, { wait: "scheduled" });
    await runMigrations(db);
    await save(db, existing, { kind: "immediate" });
    await runMigrations(db);
    assert.equal((await db.query("SELECT id FROM schema_migrations WHERE id = $1", [migration])).length, 1);
    assert.equal((await sweepNeoTaskWakes(db, start)).queued, 1);
    assert.deepEqual((await worker(db, start)).outbox?.response, { outcome: "ready" });
    assert.equal((await getNeoTask(db, actor, existing.id)).state, "running");
  } finally {
    await db.close();
    await rm(previous, { recursive: true });
  }
});

test("a superseded rule still expires its task, after a descendant's timely receipt", async () => {
  await withDb(async (db) => {
    let root = await task(db, { root: true, deadlineAt: deadline });
    await save(db, root, { kind: "one_off", at: late });
    root = await customer(db, root, { operation: "edit", details: { purpose: "Synthetic reminder, reworded",
      definition: { version: 1, completion: { kind: "settled_children", minSuccessful: 1 } }, deadlineAt: deadline } }, start);
    assert.equal((await getNeoTaskWake(db, actor, root.id, start))?.status, "superseded");

    const child = await task(db, { parentId: root.id, wait: "vendor" });
    const rule = registration("vendor-superseded");
    const wake = await save(db, child, rule);
    const { ingress, issue } = signalIngress();
    assert.equal(await ingress(db, issue(await stamped(db, child, rule, wake, monday))), "accepted");
    assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);
    assert.deepEqual((await worker(db, deadline)).outbox?.response, { outcome: "signal" });
    assert.equal((await getNeoTask(db, actor, root.id)).state, "running");
    assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);
    assert.deepEqual((await worker(db, deadline)).outbox?.response, { outcome: "expired" });
    assert.equal((await getNeoTask(db, actor, root.id)).state, "expired");
  });
});

test("a dead-lettered wake or expiry does not leave its task live past the deadline", async () => {
  await withDb(async (db) => {
    const target = await task(db, { deadlineAt: deadline });
    await save(db, target, { kind: "immediate" });
    const deadLetter = async (now: string) => {
      const claimed = await claimNextOutboxCommand(db, "crash", { now, leaseMs: 1, includeTaskWakes: true });
      await db.execute("UPDATE outbox_commands SET attempts = max_attempts WHERE id = $1", [claimed!.id]);
      const failed = (await worker(db, new Date(Date.parse(now) + 1000).toISOString())).outbox;
      assert.equal(failed?.status, "dead_letter");
    };
    assert.equal((await sweepNeoTaskWakes(db, start)).queued, 1);
    await deadLetter(start);
    assert.equal((await getNeoTaskWake(db, actor, target.id, start))?.status, "failed");
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 0);

    assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);
    await deadLetter(deadline);
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 0);
    const retry = "2025-06-02T11:01:00.000Z";
    assert.equal((await sweepNeoTaskWakes(db, retry)).queued, 1);
    assert.deepEqual((await worker(db, retry)).outbox?.response, { outcome: "expired" });
    assert.equal((await getNeoTask(db, actor, target.id)).state, "expired");
  });
});

// The parent has no wake rule. Its deadline stops its children at once; expiry follows the timely receipt (#522).
test("a child cannot run or take a late signal past a parent deadline, and the tree then expires", async () => {
  await withDb(async (db) => {
    const root = await task(db, { root: true, deadlineAt: deadline });
    const timer = await task(db, { parentId: root.id, wait: "scheduled" });
    const queued = await task(db, { parentId: root.id, wait: "scheduled" });
    const vendor = await task(db, { parentId: root.id, wait: "vendor" });
    await save(db, timer, { kind: "one_off", at: late });
    await save(db, queued, { kind: "one_off", at: monday });
    const rule = { ...registration("vendor-inherited"), deadlineAt: "2025-06-02T12:00:00.000Z" } as unknown as ReturnType<typeof registration>;
    const timely = await task(db, { parentId: root.id, wait: "vendor" });
    const timelyRule = { ...rule, sourceId: "vendor-timely" };
    const timelyWake = await save(db, timely, timelyRule);
    const wake = await save(db, vendor, rule);
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    const { ingress, issue } = signalIngress();
    assert.equal(await ingress(db, issue(await stamped(db, timely, timelyRule, timelyWake, monday))), "accepted");

    // Queued in time but handled at the parent's deadline: refused.
    assert.deepEqual((await worker(db, deadline)).outbox?.response, { outcome: "fenced" });
    assert.equal(await ingress(db, issue(await stamped(db, vendor, rule, wake, deadline))), "late");
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 1);
    await assert.rejects(change(db, vendor, { operation: "wait_timeout", evidence: { kind: "wait_timeout", id: "synthetic" } }, late));
    for (const [target, state] of [[timer, "waiting_timer"], [queued, "waiting_timer"], [vendor, "waiting_signal"]] as const) {
      const current = await getNeoTask(db, actor, target.id);
      assert.deepEqual([current.state, current.version], [state, target.version]);
    }

    // A receipt that arrived in time is still settled afterwards. It records the wait's end and permits no further step.
    assert.deepEqual((await worker(db, late)).outbox?.response, { outcome: "signal" });
    const settled = await getNeoTask(db, actor, timely.id);
    assert.equal(settled.state, "running");
    await assert.rejects(change(db, settled, { operation: "wait", reason: "vendor" }, late));
    await saveNeoTaskWake(db, actor, { taskId: timely.id, expectedTaskVersion: settled.version, expectedRevision: 1,
      rule: { kind: "immediate" } }, late);
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 0);
    assert.deepEqual(await stateOf(db, root, timer, queued, vendor, timely), Array(5).fill("expired"));
  });
});

test("a wait timeout due before a parent deadline is not delivered after it", async () => {
  await withDb(async (db) => {
    const root = await task(db, { root: true, deadlineAt: deadline });
    const queued = await task(db, { parentId: root.id, wait: "vendor" });
    const timeout = { ...registration("vendor-queued"), deadlineAt: monday } as unknown as ReturnType<typeof registration>;
    await save(db, queued, timeout);
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    assert.deepEqual((await worker(db, late)).outbox?.response, { outcome: "fenced" });

    const unswept = await task(db, { parentId: root.id, wait: "vendor" });
    await save(db, unswept, { ...timeout, sourceId: "vendor-unswept" });
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 0);
    assert.deepEqual(await stateOf(db, root, queued, unswept), ["expired", "expired", "expired"]);
    assert.equal((await db.query("SELECT 1 FROM neo_task_evidence WHERE kind = 'wait_timeout'")).length, 0);
  });
});

test("a wait timeout handled after the task's own deadline expires the task instead", async () => {
  await withDb(async (db) => {
    const queued = await task(db, { root: true, deadlineAt: deadline, wait: "vendor" });
    const timeout = { ...registration("vendor-own-queued"), deadlineAt: monday } as unknown as ReturnType<typeof registration>;
    await save(db, queued, timeout);
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    assert.deepEqual((await worker(db, late)).outbox?.response, { outcome: "fenced" });

    const unswept = await task(db, { root: true, deadlineAt: deadline, wait: "vendor" });
    await save(db, unswept, { ...timeout, sourceId: "vendor-own-unswept" });
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 2);
    for (const response of [await worker(db, late), await worker(db, late)]) {
      assert.deepEqual(response.outbox?.response, { outcome: "expired" });
    }
    for (const target of [queued, unswept]) assert.equal((await getNeoTask(db, actor, target.id)).state, "expired");
  });
});

/** A parent with a deadline and no wake rule, a child waiting for a vendor, and a tree with no deadline. */
async function unruled(db: AppDatabase, sourceId: string) {
  const root = await task(db, { root: true, deadlineAt: deadline });
  const child = await task(db, { parentId: root.id, wait: "vendor" });
  const unrelated = await task(db, { wait: "scheduled" });
  const rule = { ...registration(sourceId), deadlineAt: "2025-06-02T12:00:00.000Z" } as unknown as ReturnType<typeof registration>;
  const saved = await save(db, child, rule);
  const { ingress, issue } = signalIngress();
  const reply = async (at: string) => ingress(db, issue(await stamped(db, child, rule, saved, at)));
  return { root, child, unrelated, reply };
}

async function stateOf(db: AppDatabase, ...targets: Task[]) {
  const states: string[] = [];
  for (const { id } of targets) {
    states.push((await db.queryOne<{ state: string }>("SELECT state FROM neo_tasks WHERE id = $1", [id]))!.state);
  }
  return states;
}

test("a parent deadline without a rule expires its tree once, after the timely receipt", async () => {
  await withDb(async (db) => {
    const { root, child, unrelated, reply } = await unruled(db, "vendor-unruled");
    assert.equal(await reply(monday), "accepted");
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    // Queued but not settled: the receipt is timely, so expiry waits for it.
    await sweepNeoTaskWakes(db, late);
    assert.deepEqual(await stateOf(db, root, child), ["running", "waiting_signal"]);
    assert.deepEqual((await worker(db, late)).outbox?.response, { outcome: "signal" });

    await Promise.all([sweepNeoTaskWakes(db, deadline), sweepNeoTaskWakes(db, deadline)]);
    await sweepNeoTaskWakes(db, late);
    assert.deepEqual(await stateOf(db, root, child, unrelated), ["expired", "expired", "waiting_timer"]);
    for (const { id } of [root, child]) {
      assert.equal((await db.query("SELECT 1 FROM neo_task_events WHERE task_id = $1 AND operation IN ('expire', 'cascade_expire')", [id])).length, 1);
    }
    assert.equal((await db.query("SELECT id FROM neo_task_evidence WHERE task_id = $1 AND kind = 'signal'", [child.id])).length, 1);
    assert.equal((await db.query("SELECT id FROM outbox_commands WHERE status IN ('pending', 'retry_wait')")).length, 0);
  });
});

test("a dead-lettered receipt does not hold an expired parent open", async () => {
  await withDb(async (db) => {
    const { root, child, reply } = await unruled(db, "vendor-dead");
    assert.equal(await reply(monday), "accepted");
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    const claimed = await claimNextOutboxCommand(db, "crash", { now: monday, leaseMs: 1, includeTaskWakes: true });
    await db.execute("UPDATE outbox_commands SET attempts = max_attempts WHERE id = $1", [claimed!.id]);
    assert.equal((await worker(db, late)).outbox?.status, "dead_letter");
    assert.equal((await getNeoTaskWake(db, actor, child.id))?.status, "failed");
    await sweepNeoTaskWakes(db, late);
    assert.deepEqual(await stateOf(db, root, child), ["expired", "expired"]);
    // The receipt could not be settled. It is kept, and never turned into a step.
    assert.equal((await db.query("SELECT 1 FROM neo_task_wake_signals")).length, 1);
    assert.equal((await db.query("SELECT 1 FROM neo_task_evidence WHERE task_id = $1 AND kind = 'signal'", [child.id])).length, 0);
  });
});

test("a suspended owner or archived workspace is expired only after it is restored", async () => {
  await withDb(async (db) => {
    const personal = await unruled(db, "vendor-suspended");
    assert.equal(await personal.reply(monday), "accepted");
    const lead = await createUser(db, { phoneNumber: "+2348019700023", roles: ["merchant_owner"] });
    const owner = await workspaceOwner(db, lead.id, "Deadline Recovery");
    const root = await task(db, { owner, root: true, deadlineAt: deadline });
    const child = await task(db, { owner, parentId: root.id, wait: "scheduled" });
    await saveAs(db, owner, child, { kind: "one_off", at: monday });
    const suspend = "UPDATE users SET identity_state = $1 WHERE phone_number = $2";
    await db.execute(suspend, ["suspended", phone]);
    await setWorkspace(db, owner.workspaceId, "archived");

    assert.deepEqual(await sweepNeoTaskWakes(db, late), { queued: 0, failures: 0 });
    assert.deepEqual(await stateOf(db, personal.root, personal.child, root, child), ["running", "waiting_signal", "running", "waiting_timer"]);

    await db.execute(suspend, ["active", phone]);
    await setWorkspace(db, owner.workspaceId, "active");
    await sweepNeoTaskWakes(db, late);
    assert.deepEqual((await worker(db, late)).outbox?.response, { outcome: "signal" });
    await sweepNeoTaskWakes(db, late);
    assert.deepEqual(await stateOf(db, personal.root, personal.child, root, child), ["expired", "expired", "expired", "expired"]);
  });
});

test("a rule saved after the recovery page was read keeps the task with the rule sweep", async () => {
  await withDb(async (db) => {
    const root = await task(db, { root: true, deadlineAt: deadline });
    let saved = false;
    const racing = new Proxy(db, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (property !== "query") return typeof value === "function" ? value.bind(target) : value;
        return async (sql: string, params?: unknown[]) => {
          const rows = await target.query(sql, params);
          if (!saved && sql.includes("NOT EXISTS (SELECT 1 FROM neo_task_wake_rules")) {
            saved = true;
            await save(db, root, { kind: "immediate" });
          }
          return rows;
        };
      },
    });
    assert.deepEqual(await sweepNeoTaskWakes(racing, late), { queued: 0, failures: 0 });
    assert.equal(saved, true);
    assert.deepEqual(await stateOf(db, root), ["running"]);
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 1);
    assert.deepEqual((await worker(db, late)).outbox?.response, { outcome: "expired" });
  });
});

test("deadline recovery waits for the deadline and refused tasks cannot fill its page", async () => {
  await withDb(async (db) => {
    const lead = await createUser(db, { phoneNumber: "+2348019700023", roles: ["merchant_owner"] });
    for (let index = 0; index < 20; index++) {
      const owner = await workspaceOwner(db, lead.id, `Archived Deadline ${index}`);
      await task(db, { owner, deadlineAt: monday });
      await setWorkspace(db, owner.workspaceId, "archived");
    }
    const healthy = await task(db, { deadlineAt: deadline });
    const open = await task(db);
    assert.deepEqual(await sweepNeoTaskWakes(db, monday), { queued: 0, failures: 0 });
    assert.deepEqual(await stateOf(db, healthy, open), ["running", "running"]);
    assert.deepEqual(await sweepNeoTaskWakes(db, deadline), { queued: 0, failures: 0 });
    assert.deepEqual(await stateOf(db, healthy, open), ["expired", "running"]);
  });
});

test("an abandoned deadline or dead-lettered occurrence cannot block another child, and erasure scrubs queued work", async () => {
  await withDb(async (db) => {
    const root = await task(db, { root: true });
    const bad = await task(db, { parentId: root.id });
    const good = await task(db, { parentId: root.id });
    await save(db, bad, { kind: "immediate" });
    await save(db, good, { kind: "deadline", at: deadline });
    await sweepNeoTaskWakes(db, start);
    const claimed = await claimNextOutboxCommand(db, "crash", { now: start, leaseMs: 1, includeTaskWakes: true });
    assert.equal(claimed?.commandType, NEO_TASK_WAKE_COMMAND);
    await db.execute("UPDATE outbox_commands SET attempts = max_attempts WHERE id = $1", [claimed!.id]);
    const failed = (await worker(db, monday)).outbox!;
    assert.equal(failed.status, "dead_letter");
    assert.equal((await getNeoTaskWake(db, actor, bad.id))?.status, "failed");
    await assert.rejects(replayOutboxCommand(db, failed.id, { actorType: "system", actorId: "synthetic" }), /cannot be replayed/);
    await sweepNeoTaskWakes(db, deadline);
    assert.deepEqual((await worker(db, deadline)).outbox?.response, { outcome: "timeout" });

    const queued = await task(db, { parentId: root.id });
    await save(db, queued, { kind: "immediate" }, deadline);
    await sweepNeoTaskWakes(db, deadline);
    const outstanding = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE status = 'pending'");
    const owner = await db.queryOne<{ participant_id: string }>("SELECT participant_id FROM neo_tasks WHERE id = $1", [root.id]);
    const participantId = owner!.participant_id;
    await withCanonicalParticipantLock(db, phone, async (tx) => {
      await stopPersonalNeoTasks(tx, participantId, randomUUID(), deadline);
      assert.equal((await getOutboxCommand(tx, outstanding!.id)).status, "cancelled");
      assert.deepEqual((await getOutboxCommand(tx, outstanding!.id)).payload, {});
      assert.ok(await tx.queryOne("SELECT id FROM neo_task_wake_rules LIMIT 1"));
      await erasePersonalNeoTasks(tx, participantId);
    });
    assert.equal((await db.query("SELECT id FROM neo_task_wake_rules")).length, 0);
    assert.equal((await db.query("SELECT id FROM neo_task_wake_occurrences")).length, 0);
    assert.equal((await getOutboxCommand(db, outstanding!.id)).status, "cancelled");
    assert.deepEqual((await getOutboxCommand(db, outstanding!.id)).payload, {});
  });
});

test("a queued deadline defers for timely completion and records the derived completed outcome", async () => {
  await withDb(async (db) => {
    const root = await task(db, { root: true, deadlineAt: deadline });
    const child = await task(db, { parentId: root.id });
    await save(db, root, { kind: "deadline", at: deadline });
    assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);

    const factId = randomUUID();
    await db.execute(
      `INSERT INTO neo_task_evidence (task_id, id, kind, execution_epoch, received_at, occurred_at, ancestor_epochs)
       SELECT id, $2, 'completion', execution_epoch, $3, $3, neo_task_ancestor_epochs(parent_id) FROM neo_tasks WHERE id = $1`,
      [child.id, factId, monday],
    );
    const deferred = (await worker(db, deadline)).outbox;
    assert.equal(deferred?.status, "pending");
    assert.equal(deferred?.attempts, 0);
    assert.equal((await getNeoTaskWake(db, actor, root.id, deadline))?.lastOutcome, "queued");
    assert.equal((await change(db, child, { operation: "complete", evidence: { kind: "completion", id: factId } }, deadline)).state, "completed");
    const recovered = (await worker(db, late)).outbox;
    assert.equal(recovered?.id, deferred?.id);
    assert.deepEqual(recovered?.response, { outcome: "completed" });
    const wake = await getNeoTaskWake(db, actor, root.id, late);
    assert.equal(wake?.lastOutcome, "completed");
    assert.equal(wake?.taskState, "completed");
  });
});

test("a second identical event wait has a fresh registration and fences the first receipt", async () => {
  await withDb(async (db) => {
    const firstWait = await task(db, { wait: "vendor" });
    const rule = registration("repeat-vendor");
    const first = await save(db, firstWait, rule);
    const { ingress, issue } = signalIngress();
    const oldEvent = await stamped(db, firstWait, rule, first, monday);
    assert.equal(await ingress(db, issue(oldEvent)), "accepted");
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    assert.deepEqual((await worker(db, monday)).outbox?.response, { outcome: "signal" });

    const running = await getNeoTask(db, actor, firstWait.id);
    const secondWait = await change(db, running, { operation: "wait", reason: "vendor" }, monday);
    const second = await save(db, secondWait, rule, monday, first.revision);
    assert.equal(second.revision, first.revision + 1);
    assert.equal(second.registrationVersion, secondWait.version);
    assert.deepEqual(await save(db, secondWait, rule, monday, second.revision), second);
    assert.equal(await ingress(db, issue(oldEvent)), "refused");
    assert.equal(await ingress(db, issue(await stamped(db, secondWait, rule, second, monday))), "accepted");
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    assert.deepEqual((await worker(db, monday)).outbox?.response, { outcome: "signal" });
  });
});

test("workspace receipt arbitration requires current authority while hard expiry survives its loss", async () => {
  await withDb(async (db) => {
    const lead = await createUser(db, { phoneNumber: "+2348019700003", roles: ["merchant_owner"] });
    const member = await createUser(db, { phoneNumber: "+2348019700004", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: lead.id, name: "Synthetic Wake Workspace", environment: "test" });
    const owner = { kind: "workspace", workspaceId: workspace.id, actorUserId: member.id } as const;
    const leadActor = { ...owner, actorUserId: lead.id };
    const memberId = "workspace-wake-member";
    await db.execute(
      `INSERT INTO neo_workspace_members (id, workspace_id, user_id, role_id, status, joined_at, updated_at)
       SELECT $4, $1, $2, id, 'active', $3, $3 FROM neo_workspace_roles WHERE workspace_id = $1 AND key = 'administrator'`,
      [workspace.id, member.id, start, memberId],
    );
    await db.execute("INSERT INTO neo_workspace_member_scopes VALUES ($1, 'workspace', $2)", [memberId, workspace.id]);
    const { ingress, issue } = signalIngress();

    for (const scenario of ["authorized", "revoked_queued", "scope_removed_buffered", "revoked_without_receipt"]) {
      await db.execute("UPDATE neo_workspace_members SET status = 'active' WHERE id = $1", [memberId]);
      await db.execute("INSERT INTO neo_workspace_member_scopes VALUES ($1, 'workspace', $2) ON CONFLICT DO NOTHING", [memberId, workspace.id]);
      const target = await task(db, { owner, wait: "vendor", deadlineAt: deadline });
      const rule = registration(scenario);
      const wake = await saveNeoTaskWake(db, owner, { taskId: target.id, expectedTaskVersion: target.version,
        expectedRevision: 0, rule }, start);
      if (scenario !== "revoked_without_receipt") {
        assert.equal(await ingress(db, issue(await stamped(db, target, rule, wake, monday))), "accepted");
      }
      if (scenario === "revoked_queued") {
        assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
      }
      if (scenario === "scope_removed_buffered") {
        await db.execute("DELETE FROM neo_workspace_member_scopes WHERE member_id = $1", [memberId]);
      } else if (scenario !== "authorized") {
        await db.execute("UPDATE neo_workspace_members SET status = 'revoked' WHERE id = $1", [memberId]);
      }
      if (scenario !== "authorized") {
        assert.equal(await ingress(db, issue(await stamped(db, target, rule, wake, monday))), "refused", scenario);
      }
      if (scenario === "revoked_queued") {
        assert.deepEqual((await worker(db, deadline)).outbox?.response, { outcome: "fenced" });
      }
      assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1, scenario);
      assert.deepEqual((await worker(db, deadline)).outbox?.response,
        { outcome: scenario === "authorized" ? "signal" : "expired" }, scenario);
      assert.equal((await getNeoTask(db, leadActor, target.id)).state, scenario === "authorized" ? "running" : "expired", scenario);
      if (scenario === "authorized") {
        assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);
        assert.deepEqual((await worker(db, deadline)).outbox?.response, { outcome: "expired" });
      } else {
        assert.equal(await db.queryOne("SELECT id FROM neo_task_evidence WHERE task_id = $1 AND kind = 'signal'", [target.id]), undefined);
      }
    }

    // A read-only member reads a wake as they read its task, and cannot save one.
    const viewer = await createUser(db, { phoneNumber: "+2348019700005", roles: ["merchant_owner"] });
    await db.execute(
      `INSERT INTO neo_workspace_members (id, workspace_id, user_id, role_id, status, joined_at, updated_at)
       SELECT 'workspace-wake-viewer', $1, $2, id, 'active', $3, $3 FROM neo_workspace_roles WHERE workspace_id = $1 AND key = 'reviewer'`,
      [workspace.id, viewer.id, start],
    );
    await db.execute("INSERT INTO neo_workspace_member_scopes VALUES ('workspace-wake-viewer', 'workspace', $1)", [workspace.id]);
    const viewerActor = { ...owner, actorUserId: viewer.id };
    const watched = await task(db, { owner: leadActor });
    const rule = { taskId: watched.id, expectedTaskVersion: watched.version, expectedRevision: 0, rule: registration("viewer") };
    await saveNeoTaskWake(db, leadActor, rule, start);
    assert.equal((await getNeoTaskWake(db, viewerActor, watched.id, start))?.status, "active");
    await assert.rejects(saveNeoTaskWake(db, viewerActor, rule, start), /Access denied/);
  });
});

test("the worker drains a queued wake while task wake production is disabled", async () => {
  await withDb(async (db) => {
    const queuedTask = await task(db, { wait: "scheduled" });
    await save(db, queuedTask, { kind: "immediate" });
    assert.equal((await sweepNeoTaskWakes(db, start)).queued, 1);
    const dueTask = await task(db, { wait: "scheduled" });
    await save(db, dueTask, { kind: "immediate" });
    const source = { APP_ENV: "test", DATABASE_URL: testPostgresDatabaseUrl() };
    const productionEnabled = readEnv(source).NEO_TASK_WAKE_PRODUCTION_ENABLED;
    assert.equal(productionEnabled, false);
    assert.equal(readEnv({ ...source, NEO_TASK_WAKE_PRODUCTION_ENABLED: "true" }).NEO_TASK_WAKE_PRODUCTION_ENABLED, true);
    let passes = 0;
    const server = createAppServer({
      db,
      env: {
        APP_ENV: "test", APP_URL: "http://localhost", PROCESS_ROLE: "worker", NEO_TASK_WAKE_PRODUCTION_ENABLED: productionEnabled,
        MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
        MOCK_IDENTITY_PROVIDER: true, MOCK_NIN_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, RUN_LIVE_INTEGRATION_TESTS: false,
      },
      onWorkerStateChange: (running) => { if (!running) passes++; },
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const limit = performance.now() + 8_000;
      while (!passes) {
        assert.ok(performance.now() < limit, "The worker finished a pass");
        await delay(25);
      }
      assert.equal((await getNeoTask(db, actor, queuedTask.id)).state, "running");
      assert.equal((await getNeoTask(db, actor, dueTask.id)).state, "waiting_timer");
      assert.equal((await db.query("SELECT id FROM outbox_commands WHERE command_type = $1", [NEO_TASK_WAKE_COMMAND])).length, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

test("compatible erasure clears a completed wake for an already terminal task under hold", async () => {
  await withDb(async (db) => {
    const homesRoute = { routeId: "synthetic-homes", tenantId: "neo-homes", domain: "homes" } as const;
    const homes = { kind: "participant", context: canonicalEntryFromVerifiedRoute(homesRoute, phone)! } as const;
    const canonical = (await resolveCanonicalParticipant(db, homes.context))!;
    const target = await task(db, { wait: "scheduled", owner: homes });
    await saveNeoTaskWake(db, homes, {
      taskId: target.id, expectedTaskVersion: target.version, expectedRevision: 0, rule: { kind: "immediate" },
    }, start);
    assert.equal((await sweepNeoTaskWakes(db, start)).queued, 1);
    const wake = (await worker(db, start)).outbox!;
    assert.equal(wake.status, "completed");
    const occurrence = await db.queryOne<{ id: string }>("SELECT id FROM neo_task_wake_occurrences WHERE outbox_id = $1", [wake.id]);
    assert.ok(occurrence);
    assert.deepEqual(wake.payload, { occurrenceId: occurrence.id });
    assert.deepEqual(wake.response, { outcome: "ready" });

    const current = await getNeoTask(db, homes, target.id);
    await transitionNeoTask(db, homes, {
      taskId: target.id, expectedVersion: current.version, requestId: randomUUID(), action: { operation: "cancel" },
    }, monday);
    const admin = await createUser(db, { phoneNumber: "+2348019700009", roles: ["ops_admin"] });
    const { request } = await createPrivacyDeletionRequest(db, { userId: canonical.userId, phoneNumber: canonical.canonicalPhone });
    await applyPrivacyLegalHold(db, {
      requestId: request.id, category: "conversation_records", scopeReference: `neo-tasks:${canonical.userId}`,
      legalBasis: "Synthetic obligation", notes: "Retain task records", actor: { actorType: "admin", actorId: admin.id }, now: monday,
    });
    const authority = await homesErasureAuthority(db, "neo-homes", canonical.participantId!);
    await deleteHomesParticipantData(db, {
      tenantId: "neo-homes", participantId: canonical.participantId!, actorId: `participant:${canonical.participantId}`,
      sourceEventId: "held-task-wake-erasure", traceId: "held-task-wake-erasure", authority, now: monday,
    });

    assert.deepEqual(await db.queryOne("SELECT state FROM neo_tasks WHERE id = $1", [target.id]), { state: "cancelled" });
    assert.deepEqual(await db.queryOne("SELECT id FROM neo_task_wake_occurrences WHERE outbox_id = $1", [wake.id]), occurrence);
    const erased = await getOutboxCommand(db, wake.id);
    assert.equal(erased.status, "completed");
    assert.deepEqual(erased.payload, {});
    assert.equal(erased.response ?? null, null);
  });
});

test("opening the same vendor wait explicitly after resume fences the buffered reply", async () => {
  await withDb(async (db) => {
    const oldWait = await task(db, { wait: "vendor" });
    const rule = registration("same-vendor-after-resume");
    const oldWake = await save(db, oldWait, rule);
    const { ingress, issue } = signalIngress();
    const buffered = await stamped(db, oldWait, rule, oldWake, monday);

    const paused = await transitionNeoTask(db, actor, { taskId: oldWait.id, requestId: randomUUID(),
      expectedVersion: oldWait.version, action: { operation: "pause" } }, monday);
    assert.equal(await ingress(db, issue(buffered)), "accepted");
    const newTime = "2025-06-02T08:01:00.000Z";
    const resumed = await transitionNeoTask(db, actor, { taskId: oldWait.id, requestId: randomUUID(),
      expectedVersion: paused.version, action: { operation: "resume" } }, newTime);
    const newWait = await change(db, resumed, { operation: "wait", reason: "vendor" }, newTime);
    assert.equal((await getNeoTaskWake(db, actor, newWait.id, newTime))?.status, "superseded");

    const newWake = await save(db, newWait, rule, newTime, oldWake.revision);
    assert.equal(newWake.revision, oldWake.revision + 1);
    assert.equal(newWake.registrationVersion, newWait.version);
    assert.deepEqual(await save(db, newWait, rule, newTime, newWake.revision), newWake);
    assert.equal(await ingress(db, issue(buffered)), "refused");
    assert.equal(await ingress(db, issue(await stamped(db, newWait, rule, newWake, newTime))), "accepted");
    assert.equal((await sweepNeoTaskWakes(db, newTime)).queued, 1);
    assert.deepEqual((await worker(db, newTime)).outbox?.response, { outcome: "signal" });
    const facts = await db.query<{ received_at: Date }>(
      "SELECT received_at FROM neo_task_evidence WHERE task_id = $1 AND kind = 'signal'", [newWait.id],
    );
    assert.deepEqual(facts.map(({ received_at }) => received_at.toISOString()), [newTime]);
  });
});

test("restored authority lets a fenced event wait time out once and its sibling still advances", async () => {
  await withDb(async (db, schema) => {
    const lead = await createUser(db, { phoneNumber: "+2348019700013", roles: ["merchant_owner"] });
    const member = await createUser(db, { phoneNumber: "+2348019700014", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: lead.id, name: "Restored Wake Workspace", environment: "test" });
    const owner = { kind: "workspace", workspaceId: workspace.id, actorUserId: member.id } as const;
    const leadActor = { ...owner, actorUserId: lead.id };
    const memberId = randomUUID();
    await db.execute(
      `INSERT INTO neo_workspace_members (id, workspace_id, user_id, role_id, status, joined_at, updated_at)
       SELECT $4, $1, $2, id, 'active', $3, $3 FROM neo_workspace_roles WHERE workspace_id = $1 AND key = 'administrator'`,
      [workspace.id, member.id, start, memberId],
    );
    await db.execute("INSERT INTO neo_workspace_member_scopes VALUES ($1, 'workspace', $2)", [memberId, workspace.id]);
    const root = await task(db, { root: true, owner: leadActor });
    const target = await task(db, { parentId: root.id, owner, wait: "vendor" });
    const sibling = await task(db, { parentId: root.id, owner: leadActor, wait: "vendor" });
    const rule = registration("restored-authority");
    const siblingRule = registration("independent-vendor");
    const input = { taskId: target.id, expectedTaskVersion: target.version, expectedRevision: 0, rule };
    const wake = await saveNeoTaskWake(db, owner, input, start);
    const siblingWake = await saveNeoTaskWake(db, leadActor, { taskId: sibling.id, expectedTaskVersion: sibling.version,
      expectedRevision: 0, rule: siblingRule }, start);
    const { ingress, issue } = signalIngress();
    const receipt = await stamped(db, target, rule, wake, monday);
    assert.equal(await ingress(db, issue(receipt)), "accepted");
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);

    const role = (roleKey: "administrator" | "reviewer", now: string) => changeNeoWorkspaceMemberRole(db, {
      actorUserId: lead.id, workspaceId: workspace.id, memberId, roleKey, now,
    });
    await role("reviewer", monday);
    const fenced = (await worker(db, monday)).outbox!;
    assert.deepEqual(fenced.response, { outcome: "fenced" });
    assert.equal(await ingress(db, issue(receipt)), "refused");
    await role("administrator", monday);
    assert.deepEqual(await saveNeoTaskWake(db, owner, { ...input, expectedRevision: wake.revision }, monday), wake);
    assert.equal(await ingress(db, issue(receipt)), "duplicate");

    const siblingReceipt = await stamped(db, sibling, siblingRule, siblingWake, monday);
    assert.equal(await ingress(db, issue({ ...siblingReceipt, receivedAt: deadline })), "late");
    assert.equal(await ingress(db, issue(siblingReceipt)), "accepted");
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    assert.deepEqual((await worker(db, monday)).outbox?.response, { outcome: "signal" });

    // The first timeout can itself lose authority before claim. It must not strand the open wait.
    assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);
    await role("reviewer", deadline);
    const fencedTimeout = (await worker(db, deadline)).outbox!;
    assert.deepEqual(fencedTimeout.response, { outcome: "fenced" });
    await role("administrator", deadline);
    const peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    try {
      const sweeps = await Promise.all([sweepNeoTaskWakes(db, deadline), sweepNeoTaskWakes(peer, deadline)]);
      assert.equal(sweeps.reduce((sum, sweep) => sum + sweep.queued, 0), 1);
      assert.ok(sweeps.every(({ failures }) => failures === 0));
      const claims = await Promise.all([worker(db, deadline), worker(peer, deadline)]);
      const settled = claims.flatMap(({ outbox }) => outbox ? [outbox] : []);
      assert.equal(settled.length, 1);
      assert.deepEqual(settled[0]?.response, { outcome: "timeout" });
      assert.notEqual(settled[0]?.id, fenced.id);
      assert.notEqual(settled[0]?.id, fencedTimeout.id);
    } finally {
      await peer.close();
    }
    for (const command of [fenced, fencedTimeout]) {
      assert.deepEqual((await getOutboxCommand(db, command.id)).response, { outcome: "fenced" });
    }
    const targetWake = await getNeoTaskWake(db, leadActor, target.id, late);
    assert.equal(targetWake?.taskState, "running");
    assert.equal(targetWake?.status, "exhausted");
    assert.equal(targetWake?.lastOutcome, "timeout");
    assert.equal((await getNeoTask(db, leadActor, sibling.id)).state, "running");
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 0);
    const facts = await db.query<{ kind: string }>("SELECT kind FROM neo_task_evidence WHERE task_id = $1", [target.id]);
    assert.deepEqual(facts.map(({ kind }) => kind), ["wait_timeout"]);
  });
});

async function workspaceOwner(db: AppDatabase, userId: string, name: string) {
  const workspace = await createNeoWorkspace(db, { actorUserId: userId, name, environment: "test" });
  return { kind: "workspace", workspaceId: workspace.id, actorUserId: userId } as const;
}

function saveAs(db: AppDatabase, owner: NeoTaskActor, target: Task, rule: Rule, expectedRevision = 0) {
  return saveNeoTaskWake(db, owner, { taskId: target.id, expectedTaskVersion: target.version, expectedRevision, rule }, start);
}

function setWorkspace(db: AppDatabase, workspaceId: string, status: "active" | "archived") {
  return db.execute("UPDATE neo_workspaces SET status = $2, archived_at = $3 WHERE id = $1",
    [workspaceId, status, status === "archived" ? start : null]);
}

test("refused workspaces and owners cannot fill the bounded sweep", async () => {
  await withDb(async (db) => {
    const lead = await createUser(db, { phoneNumber: "+2348019700023", roles: ["merchant_owner"] });
    for (let index = 0; index < 20; index++) {
      const owner = await workspaceOwner(db, lead.id, `Archived Wake ${index}`);
      const target = await task(db, { owner, deadlineAt: index % 2 ? monday : undefined });
      await saveAs(db, owner, target, { kind: "immediate" });
      await setWorkspace(db, owner.workspaceId, "archived");
    }
    const healthy = await task(db);
    await save(db, healthy, { kind: "one_off", at: monday });
    assert.deepEqual(await sweepNeoTaskWakes(db, monday), { queued: 1, failures: 0 });
    assert.deepEqual((await worker(db, monday)).outbox?.response, { outcome: "ready" });

    for (let index = 0; index < 20; index++) {
      const target = await task(db, { owner: other, deadlineAt: index % 2 ? monday : undefined });
      await saveAs(db, other, target, { kind: "immediate" });
    }
    const suspended = "UPDATE users SET identity_state = $1 WHERE phone_number = '+2348019700002'";
    await db.execute(suspended, ["suspended"]);
    const next = await task(db);
    await save(db, next, { kind: "one_off", at: deadline });
    assert.deepEqual(await sweepNeoTaskWakes(db, deadline), { queued: 1, failures: 0 });
    await db.execute(suspended, ["active"]);
    assert.deepEqual(await sweepNeoTaskWakes(db, deadline), { queued: 20, failures: 0 });
  });
});

test("a dead-lettered expiry fails its exhausted rule instead of being reselected", async () => {
  await withDb(async (db) => {
    const target = await task(db, { deadlineAt: deadline });
    await save(db, target, { kind: "immediate" });
    await sweepNeoTaskWakes(db, start);
    await worker(db, start);
    assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);
    const claimed = await claimNextOutboxCommand(db, "crash", { now: deadline, leaseMs: 1, includeTaskWakes: true });
    await db.execute("UPDATE outbox_commands SET attempts = max_attempts WHERE id = $1", [claimed!.id]);
    assert.equal((await worker(db, late)).outbox?.status, "dead_letter");
    assert.equal((await getNeoTaskWake(db, actor, target.id))?.status, "failed");
  });
});

test("a lost database connection retries a local wake and leaves sending commands alone", async () => {
  await withDb(async (db) => {
    const target = await task(db, { wait: "scheduled" });
    await save(db, target, { kind: "immediate" });
    await sweepNeoTaskWakes(db, start);
    await db.execute(`CREATE SEQUENCE test_drop_once;
      CREATE FUNCTION test_drop_connection() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF nextval('test_drop_once') = 1 THEN PERFORM pg_terminate_backend(pg_backend_pid()); END IF; RETURN NEW; END $$;
      CREATE TRIGGER test_drop_connection BEFORE UPDATE ON outbox_commands
      FOR EACH ROW WHEN (NEW.status = 'completed') EXECUTE FUNCTION test_drop_connection();`);
    const lost = (await worker(db, start)).outbox!;
    assert.equal(lost.status, "retry");
    assert.equal((await getNeoTask(db, actor, target.id)).state, "waiting_timer");
    assert.deepEqual((await worker(db, monday)).outbox?.response, { outcome: "ready" });
    assert.equal((await getNeoTask(db, actor, target.id)).state, "running");
    assert.equal((await db.query("SELECT id FROM neo_task_evidence WHERE task_id = $1", [target.id])).length, 1);

    // A dropped idle socket surfaces from the driver without a SQLSTATE.
    const dropped = [new Error("Connection terminated unexpectedly"),
      new Error("Client has encountered a connection error and is not queryable"),
      Object.assign(new Error("Synthetic disconnect"), { code: "08006" }),
      Object.assign(new Error("Synthetic connection limit"), { code: "53300" })];
    for (const [index, error] of dropped.entries()) {
      const current = await getNeoTask(db, actor, target.id);
      await save(db, { ...target, version: current.version },
        { kind: "one_off", at: `2025-06-02T07:0${index + 1}:00Z` }, start, index + 1);
      await sweepNeoTaskWakes(db, monday);
      const failed = await runDurableWorkerOnce(db, { ...handlers, taskWakeOutbox: async (tx, command, run) => {
        await run({ execute: async () => { throw error; }, recordFailure: async () => {} });
      } }, { now: monday, workerId: "task-wake-test" });
      assert.equal(failed.outbox?.status, "retry", error.message);
      assert.deepEqual((await worker(db, late)).outbox?.response, { outcome: "ready" });
    }

    const { command } = await enqueueOutboxCommand(db, {
      tenantId: "neo", domain: "neo-task", commandContractVersion: "synthetic@1", commandType: NEO_SCHEDULED_COMMAND,
      aggregateType: "synthetic", aggregateId: "synthetic-send", payload: {}, idempotencyKey: "synthetic-send",
      orderingSequence: 1, provider: "local", now: late,
    });
    const scheduled = await runDurableWorkerOnce(db, { ...handlers, scheduledOutbox: {
      lockScope: async () => {},
      execute: async () => { throw Object.assign(new Error("Synthetic disconnect"), { code: "57P01" }); },
      recordFailure: async () => {},
    } }, { now: late, workerId: "task-wake-test" });
    assert.equal(scheduled.outbox?.id, command.id);
    assert.equal(scheduled.outbox?.status, "dead_letter");
  });
});

test("a refused one-off or deadline claim keeps its slot until the task can take it", async () => {
  await withDb(async (db) => {
    const lead = await createUser(db, { phoneNumber: "+2348019700033", roles: ["merchant_owner"] });
    const member = await createUser(db, { phoneNumber: "+2348019700034", roles: ["merchant_owner"] });
    const leadActor = await workspaceOwner(db, lead.id, "Refused Claim Workspace");
    const { workspaceId } = leadActor;
    const owner = { ...leadActor, actorUserId: member.id };
    const memberId = randomUUID();
    await db.execute(
      `INSERT INTO neo_workspace_members (id, workspace_id, user_id, role_id, status, joined_at, updated_at)
       SELECT $4, $1, $2, id, 'active', $3, $3 FROM neo_workspace_roles WHERE workspace_id = $1 AND key = 'administrator'`,
      [workspaceId, member.id, start, memberId],
    );
    await db.execute("INSERT INTO neo_workspace_member_scopes VALUES ($1, 'workspace', $2)", [memberId, workspaceId]);
    const role = (roleKey: "administrator" | "reviewer") => changeNeoWorkspaceMemberRole(db, {
      actorUserId: lead.id, workspaceId, memberId, roleKey, now: start,
    });
    const root = await task(db, { root: true, owner: leadActor });
    const unresolved = async (kind: "effect_unknown" | "effect_resolved") => {
      const id = randomUUID();
      await db.execute(
        `INSERT INTO neo_task_evidence (task_id, id, kind, execution_epoch, received_at, effect_id, unknown_fact_id, ancestor_epochs)
         SELECT id, $2, $3, execution_epoch, $4, 'synthetic-effect',
           CASE WHEN $3 = 'effect_resolved' THEN (SELECT fact.id FROM neo_task_evidence fact
             WHERE fact.task_id = $1 AND fact.kind = 'effect_unknown') END,
           neo_task_ancestor_epochs(parent_id) FROM neo_tasks WHERE id = $1`, [root.id, id, kind, start],
      );
      return { kind, id } as const;
    };

    let parent = root;
    const scenarios: { name: string; rule: Rule; refuse: (target: Task) => Promise<unknown>; restore?: () => Promise<unknown>; outcome: string }[] = [
      { name: "role removed", rule: { kind: "one_off", at: start }, outcome: "ready",
        refuse: () => role("reviewer"), restore: () => role("administrator") },
      { name: "workspace archived", rule: { kind: "deadline", at: start }, outcome: "timeout",
        refuse: () => setWorkspace(db, workspaceId, "archived"), restore: () => setWorkspace(db, workspaceId, "active") },
      { name: "parent reconciling", rule: { kind: "immediate" }, outcome: "ready",
        refuse: async () => { parent = await change(db, parent, { operation: "reconcile", evidence: await unresolved("effect_unknown") }, start, leadActor); },
        restore: async () => { parent = await change(db, parent, { operation: "resolve", evidence: await unresolved("effect_resolved") }, start, leadActor); } },
      { name: "one-off enters timer wait", rule: { kind: "one_off", at: start }, outcome: "ready",
        refuse: (target) => change(db, target, { operation: "wait", reason: "scheduled" }, start, owner) },
      { name: "deadline enters timer wait", rule: { kind: "deadline", at: start }, outcome: "timeout",
        refuse: (target) => change(db, target, { operation: "wait", reason: "scheduled" }, start, owner) },
      { name: "last recurrence", rule: { kind: "daily", local: "2025-06-02T08:00", maxOccurrences: 1, endsAt: late }, outcome: "ready",
        refuse: (target) => change(db, target, { operation: "wait", reason: "scheduled" }, start, owner) },
    ];
    for (const { name, rule, refuse, restore, outcome } of scenarios) {
      const target = await task(db, { parentId: root.id, owner });
      const saved = await saveAs(db, owner, target, rule);
      assert.equal((await sweepNeoTaskWakes(db, start)).queued, 1, name);
      await refuse(target);
      assert.deepEqual((await worker(db, start)).outbox?.response, { outcome: "fenced" }, name);
      if (restore) {
        assert.equal((await sweepNeoTaskWakes(db, start)).queued, 0, name);
        await restore();
      }
      assert.equal((await getNeoTaskWake(db, leadActor, target.id, start))?.status, "active", name);
      assert.equal((await sweepNeoTaskWakes(db, start)).queued, 1, name);
      assert.deepEqual((await worker(db, start)).outbox?.response, { outcome }, name);
      assert.equal((await getNeoTask(db, leadActor, target.id)).state, "running", name);
      const settled = await getNeoTaskWake(db, leadActor, target.id, start);
      assert.equal(settled?.status, "exhausted", name);
      assert.equal(settled?.revision, saved.revision, name);
      assert.equal(settled?.lastOutcome, outcome, name);
      assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 0, name);
    }
  });
});

test("a refused expiry is claimed again once the workspace can settle it", async () => {
  await withDb(async (db) => {
    const lead = await createUser(db, { phoneNumber: "+2348019700043", roles: ["merchant_owner"] });
    const owner = await workspaceOwner(db, lead.id, "Refused Expiry Workspace");
    const target = await task(db, { owner, deadlineAt: deadline });
    await saveAs(db, owner, target, { kind: "one_off", at: late });
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);
      await setWorkspace(db, owner.workspaceId, "archived");
      assert.deepEqual((await worker(db, deadline)).outbox?.response, { outcome: "fenced" });
      assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 0);
      await setWorkspace(db, owner.workspaceId, "active");
    }
    assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);
    assert.deepEqual((await worker(db, deadline)).outbox?.response, { outcome: "expired" });
    assert.equal((await getNeoTask(db, owner, target.id)).state, "expired");
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 0);
  });
});

test("the rollback drain query lists accepted replies that no sweep has handed off", async () => {
  const runbook = await readFile(new URL("../../../docs/neo-core/OPERATOR-RUNBOOK.md", import.meta.url), "utf8");
  const query = runbook.split("## Recover local task wakes")[1]?.match(/```sql\n([\s\S]*?)```/)?.[1];
  assert.ok(query, "The task wake runbook has a drain query");
  await withDb(async (db) => {
    const { ingress, issue } = signalIngress();
    const pending = async () => (await db.query<{ task_id: string }>(query)).map((row) => row.task_id).sort();
    const rule = registration("unswept-reply");
    const open = await task(db, { wait: "vendor", deadlineAt: late });
    const early = await task(db);
    const targets = [open, early];
    for (const target of targets) {
      const saved = await save(db, target, rule);
      assert.equal(await ingress(db, issue(await stamped(db, target, rule, saved, monday))), "accepted");
    }
    assert.deepEqual(await pending(), targets.map(({ id }) => id).sort());
    await assert.rejects(change(db, open, { operation: "expire" }, late), /wake signal/);

    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    assert.deepEqual((await worker(db, monday)).outbox?.response, { outcome: "signal" });
    assert.deepEqual(await pending(), [early.id]);
    await transitionNeoTask(db, actor, { taskId: early.id, requestId: randomUUID(),
      expectedVersion: early.version, action: { operation: "cancel" } }, monday);
    assert.deepEqual(await pending(), []);
  });
});

async function customer(db: AppDatabase, target: Task, action: Parameters<typeof transitionNeoTask>[2]["action"], now: string) {
  return transitionNeoTask(db, actor, { taskId: target.id, requestId: randomUUID(), expectedVersion: target.version, action }, now);
}

async function occurrences(db: AppDatabase, target: Task) {
  return (await db.query<{ due_at: Date; status: string; missed_count: number }>(
    `SELECT occurrence.due_at, occurrence.status, occurrence.missed_count FROM neo_task_wake_occurrences occurrence
     JOIN neo_task_wake_rules rule ON rule.id = occurrence.rule_id JOIN outbox_commands command ON command.id = occurrence.outbox_id
     WHERE rule.task_id = $1 ORDER BY command.created_at, occurrence.due_at, occurrence.missed_count`, [target.id],
  )).map((row) => [row.due_at.toISOString(), row.status, row.missed_count]);
}

test("a wake that never ran can be saved again at the same time, and one that ran is not repeated", async () => {
  await withDb(async (db) => {
    const oneOff = { kind: "one_off", at: monday } as const;
    const retry = "2025-06-02T08:05:00.000Z";
    const purpose = { operation: "edit", details: { purpose: "Synthetic reminder, reworded",
      definition: { version: 1, completion: { kind: "verified_fact" } } } } as const;

    let edited = await task(db);
    await save(db, edited, oneOff);
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    edited = await customer(db, edited, purpose, monday);
    // Saving before the obsolete command settles must not lose the slot either.
    assert.equal((await save(db, edited, oneOff, monday, 1)).revision, 2);
    assert.deepEqual((await worker(db, monday)).outbox?.response, { outcome: "fenced" });
    assert.equal((await sweepNeoTaskWakes(db, retry)).queued, 1);
    assert.deepEqual((await worker(db, retry)).outbox?.response, { outcome: "ready" });
    assert.equal((await getNeoTaskWake(db, actor, edited.id, retry))?.lastOutcome, "ready");

    edited = await customer(db, edited, purpose, retry);
    // The same instant written as a wall-clock rule is a new revision, but that run already happened.
    assert.equal((await save(db, edited, { kind: "scheduled", local: "2025-06-02T09:00" }, retry, 2)).revision, 3);
    assert.equal((await sweepNeoTaskWakes(db, retry)).queued, 0);
    const kept = await getNeoTaskWake(db, actor, edited.id, retry);
    assert.deepEqual([kept?.status, kept?.lastOutcome], ["exhausted", "ready"]);

    let paused = await task(db);
    await save(db, paused, oneOff);
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    paused = await customer(db, paused, { operation: "pause" }, monday);
    assert.deepEqual((await worker(db, monday)).outbox?.response, { outcome: "fenced" });
    paused = await customer(db, paused, { operation: "resume" }, retry);
    assert.equal((await getNeoTaskWake(db, actor, paused.id, retry))?.lastOutcome, "fenced");
    // A replayed first save keeps its receipt. A save against the current revision asks for the wake again.
    assert.equal((await save(db, paused, oneOff, retry, 0)).revision, 1);
    const again = await save(db, paused, oneOff, retry, 1);
    assert.deepEqual([again.revision, again.status, again.nextDueAt], [2, "active", monday]);
    assert.equal((await sweepNeoTaskWakes(db, retry)).queued, 1);
    assert.deepEqual((await worker(db, retry)).outbox?.response, { outcome: "ready" });
    assert.equal((await save(db, paused, oneOff, retry, 2)).revision, 2);
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 0);

    const failed = await task(db);
    await save(db, failed, oneOff);
    assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1);
    const claimed = await claimNextOutboxCommand(db, "crash", { now: monday, leaseMs: 1, includeTaskWakes: true });
    await db.execute("UPDATE outbox_commands SET attempts = max_attempts WHERE id = $1", [claimed!.id]);
    assert.equal((await worker(db, retry)).outbox?.status, "dead_letter");
    assert.equal((await save(db, failed, oneOff, retry, 1)).revision, 2);
    assert.equal((await sweepNeoTaskWakes(db, retry)).queued, 1);
    assert.deepEqual((await worker(db, retry)).outbox?.response, { outcome: "ready" });
  });
});

test("a timer that pause or the skip policy suppressed reports skipped instead of ending without a word", async () => {
  await withDb(async (db) => {
    let paused = await task(db);
    await save(db, paused, { kind: "one_off", at: monday });
    paused = await customer(db, paused, { operation: "pause" }, start);
    paused = await customer(db, paused, { operation: "resume" }, deadline);
    const skip = await task(db);
    await save(db, skip, { kind: "daily", local: "2025-06-02T09:00", maxOccurrences: 1, endsAt: late, missed: "skip" });
    assert.deepEqual(await sweepNeoTaskWakes(db, late), { queued: 0, failures: 0 });
    for (const target of [paused, skip]) {
      const wake = await getNeoTaskWake(db, actor, target.id, late);
      assert.deepEqual([wake?.status, wake?.lastOutcome, wake?.nextDueAt], ["exhausted", "skipped", undefined]);
    }
    // A wake saved after the resume is a new request, including one whose time has already passed.
    assert.equal((await save(db, paused, { kind: "one_off", at: start }, late, 1)).revision, 2);
    assert.equal((await sweepNeoTaskWakes(db, late)).queued, 1);
    assert.deepEqual((await worker(db, late)).outbox?.response, { outcome: "ready" });
  });
});

test("a refused run is reclaimed after a restart with its missed count, and the skip policy keeps an accepted last run", async () => {
  await withDb(async (db, schema) => {
    const rule = { kind: "daily", local: "2025-06-02T09:00", maxOccurrences: 3, endsAt: "2025-06-05T07:00:00Z" } as const;
    const last = "2025-06-04T08:00:00.000Z";
    const muchLater = "2025-06-04T11:00:00.000Z";
    const refuse = (target: Task, at: string) => change(db, target, { operation: "wait", reason: "scheduled" }, at);

    // Two slots passed during downtime. The last one is refused and taken later.
    const coalesced = await task(db);
    await save(db, coalesced, rule);
    assert.equal((await sweepNeoTaskWakes(db, last)).queued, 1);
    await refuse(coalesced, last);
    assert.deepEqual((await worker(db, last)).outbox?.response, { outcome: "fenced" });

    const skipping = await task(db);
    await save(db, skipping, { ...rule, local: "2025-06-04T09:00", maxOccurrences: 1, missed: "skip" });
    assert.equal((await sweepNeoTaskWakes(db, last)).queued, 2);
    await refuse(skipping, last);
    await worker(db, last);
    await worker(db, last);
    assert.equal((await getNeoTaskWake(db, actor, skipping.id, muchLater))?.nextDueAt, last);

    const restarted = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    try {
      assert.equal((await sweepNeoTaskWakes(restarted, muchLater)).queued, 1);
      assert.deepEqual((await worker(restarted, muchLater)).outbox?.response, { outcome: "ready" });
      assert.deepEqual(await occurrences(restarted, skipping), [[last, "fenced", 0], [last, "ready", 0]]);
      assert.deepEqual(await occurrences(restarted, coalesced), [[last, "fenced", 2], [last, "ready", 2]]);
      assert.equal((await sweepNeoTaskWakes(restarted, muchLater)).queued, 0);
    } finally { await restarted.close(); }
  });
});

test("a run refused before a later slot is counted once in the next handoff and cleared by delivery or pause", async () => {
  await withDb(async (db) => {
    const day = (index: number) => `2025-06-0${2 + index}T08:00:00.000Z`;
    const rule = { kind: "daily", local: "2025-06-02T09:00", maxOccurrences: 5, endsAt: "2025-06-08T08:00:00Z" } as const;
    const target = await task(db);
    await save(db, target, rule);
    assert.equal((await sweepNeoTaskWakes(db, day(1))).queued, 1);
    const waiting = await change(db, target, { operation: "wait", reason: "scheduled" }, day(1));
    assert.deepEqual((await worker(db, day(1))).outbox?.response, { outcome: "fenced" });
    for (const index of [2, 3]) {
      assert.equal((await sweepNeoTaskWakes(db, day(index))).queued, 1);
      assert.deepEqual((await worker(db, day(index))).outbox?.response, { outcome: "ready" });
    }
    assert.ok(waiting.version < (await getNeoTask(db, actor, target.id)).version);
    // Day 0 was missed and day 1 refused, so day 2 stands for both. Day 3 starts again from nothing.
    assert.deepEqual(await occurrences(db, target), [
      [day(1), "fenced", 1], [day(2), "ready", 2], [day(3), "ready", 0],
    ]);

    // A customer pause suppresses the refused run. It is not a missed one.
    let paused = await task(db);
    await save(db, paused, rule);
    assert.equal((await sweepNeoTaskWakes(db, day(0))).queued, 1);
    paused = await customer(db, paused, { operation: "pause" }, day(0));
    assert.deepEqual((await worker(db, day(0))).outbox?.response, { outcome: "fenced" });
    await customer(db, paused, { operation: "resume" }, "2025-06-02T09:00:00.000Z");
    assert.equal((await sweepNeoTaskWakes(db, day(1))).queued, 1);
    assert.deepEqual(await occurrences(db, paused), [[day(0), "fenced", 0], [day(1), "queued", 0]]);
  });
});

test("a due run waits out an approval, runs once after it, and cannot outlive the task deadline", async () => {
  await withDb(async (db, schema) => {
    const userId = (await resolveCanonicalParticipant(db, actor.context))!.userId;
    const confirmations = {
      schemaVersion: "neo-domain-confirmation-registration-v1", domain: "neo-task", actionContractVersion: "synthetic-action-v1",
      codecs: { payment: { payloadSchemaVersion: "synthetic-payment-v1", validate: (_payload: { taskEpoch: number }) => {} } },
    } as const;
    const requestApproval = async (target: Task) => {
      const binding = { tenantId: "neo", actorId: userId, subjectId: target.id, sessionId: `neo-task:${target.id}` };
      const { confirmation, token } = await createDomainConfirmation(db, confirmations, { ...binding, actionType: "payment",
        subjectType: "neo_task", payload: { taskEpoch: target.epoch }, displayedSummary: "Synthetic approval",
        expiresAt: deadline, idempotencyKey: randomUUID(), now: monday });
      const evidence = { kind: "approval", id: confirmation.id } as const;
      return { waiting: await change(db, target, { operation: "wait", reason: "payment", evidence }, monday), evidence,
        approve: async () => {
          await claimDomainConfirmation(db, confirmations, { ...binding, token, confirmationEventId: randomUUID(), now: monday });
          await completeDomainConfirmation(db, confirmations, { tenantId: binding.tenantId, id: confirmation.id, result: {}, now: monday });
        } };
    };
    const peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    try {
      for (const answer of ["approved", "unanswered"] as const) {
        const target = await task(db);
        await save(db, target, { kind: "one_off", at: monday });
        assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 1, answer);
        const approval = await requestApproval(target);
        assert.deepEqual((await worker(db, monday)).outbox?.response, { outcome: "fenced" }, answer);
        assert.equal((await sweepNeoTaskWakes(db, monday)).queued, 0, answer);
        assert.equal((await getNeoTaskWake(db, actor, target.id, monday))?.status, "active", answer);
        assert.equal((await getNeoTask(db, actor, target.id)).state, "waiting_approval", answer);

        const at = answer === "approved" ? monday : deadline;
        if (answer === "approved") await approval.approve();
        await Promise.all([
          change(db, approval.waiting, answer === "approved" ? { operation: "continue", evidence: approval.evidence }
            : { operation: "approval_timeout", evidence: { kind: "approval_timeout", id: approval.evidence.id } }, at),
          sweepNeoTaskWakes(peer, at).then(() => worker(peer, at)),
        ]);
        await sweepNeoTaskWakes(peer, at);
        await worker(peer, at);
        assert.deepEqual(await occurrences(db, target), [[monday, "fenced", 0], [monday, "ready", 0]], answer);
        assert.equal((await getNeoTask(db, actor, target.id)).state, "running", answer);
        assert.equal((await sweepNeoTaskWakes(db, late)).queued, 0, answer);
      }

      // Approval in time, settled while the hard deadline is claimed: either order ends in expiry, never in a run.
      const expiring = await task(db, { deadlineAt: deadline });
      await save(db, expiring, { kind: "one_off", at: late });
      const approval = await requestApproval(expiring);
      await approval.approve();
      assert.equal((await sweepNeoTaskWakes(db, deadline)).queued, 1);
      const [settled] = await Promise.allSettled([
        change(db, approval.waiting, { operation: "continue", evidence: approval.evidence }, deadline), worker(peer, deadline),
      ]);
      if (settled.status === "rejected") assert.match(String(settled.reason), /Task (version changed|ancestor changed|operation is not allowed)/);
      assert.equal((await getNeoTask(db, actor, expiring.id)).state, "expired");
      assert.equal((await getNeoTaskWake(db, actor, expiring.id, late))?.lastOutcome, "expired");
      assert.equal((await sweepNeoTaskWakes(db, late)).queued, 0);
    } finally { await peer.close(); }
  });
});

test("deleting a workspace removes its wakes, clears their commands and leaves another workspace running", async () => {
  await withDb(async (db, schema) => {
    const lead = await createUser(db, { phoneNumber: "+2348019700053", roles: ["merchant_owner"] });
    const kept = await workspaceOwner(db, lead.id, "Kept Wake Workspace");
    // Audit events pin a workspace created by the service, so only one without audit history can be deleted.
    const doomed = { ...kept, workspaceId: "deleted-wake-workspace" };
    await db.execute(`INSERT INTO neo_workspaces
      SELECT (jsonb_populate_record(source, jsonb_build_object('id', $1::text, 'slug', $1::text))).* FROM neo_workspaces source WHERE id = $2`,
      [doomed.workspaceId, kept.workspaceId]);
    await db.execute(`INSERT INTO neo_workspace_roles
      SELECT (jsonb_populate_record(source, jsonb_build_object('id', 'deleted-' || id, 'workspace_id', $1::text))).*
      FROM neo_workspace_roles source WHERE workspace_id = $2 AND key = 'owner'`, [doomed.workspaceId, kept.workspaceId]);
    await db.execute(`INSERT INTO neo_workspace_members
      SELECT (jsonb_populate_record(source, jsonb_build_object('id', 'deleted-' || id, 'workspace_id', $1::text, 'role_id', 'deleted-' || role_id))).*
      FROM neo_workspace_members source WHERE workspace_id = $2`, [doomed.workspaceId, kept.workspaceId]);
    const immediate = { kind: "immediate" } as const;

    const done = await task(db, { owner: doomed });
    await saveAs(db, doomed, done, immediate);
    await sweepNeoTaskWakes(db, start);
    assert.deepEqual((await worker(db, start)).outbox?.response, { outcome: "ready" });
    const root = await task(db, { owner: doomed, root: true });
    await saveAs(db, doomed, root, immediate);
    await saveAs(db, doomed, await task(db, { owner: doomed, parentId: root.id }), immediate);
    const waiting = await task(db, { owner: doomed, wait: "vendor" });
    const rule = registration("deleted-workspace");
    const wake = await saveAs(db, doomed, waiting, rule);
    const { ingress, issue } = signalIngress();
    const reply = await stamped(db, waiting, rule, wake, start);
    assert.equal(await ingress(db, issue(reply)), "accepted");
    assert.equal((await sweepNeoTaskWakes(db, start)).queued, 3);
    const claimed = await claimNextOutboxCommand(db, "in-flight", { now: start, includeTaskWakes: true });
    const survivor = await task(db, { owner: kept });
    await saveAs(db, kept, survivor, immediate);
    assert.equal((await sweepNeoTaskWakes(db, start)).queued, 1);

    // Another worker may hold a claim or be settling a wake while the workspace goes.
    const peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    try {
      await Promise.all([worker(peer, start), db.execute("DELETE FROM neo_workspaces WHERE id = $1", [doomed.workspaceId])]);
      while ((await worker(peer, late)).outbox) { /* drain what is left */ }
    } finally { await peer.close(); }

    assert.equal((await db.query("SELECT id FROM neo_tasks WHERE tenant_id = $1", [doomed.workspaceId])).length, 0);
    assert.equal((await db.query("SELECT id FROM neo_task_wake_rules")).length, 1);
    assert.equal((await db.query("SELECT rule_id FROM neo_task_wake_signals")).length, 0);
    const commands = await db.query<{ id: string; status: string; canonical_payload_json: string; response_json: string | null; erased: boolean }>(
      `SELECT id, status, canonical_payload_json, response_json, privacy_erased_at IS NOT NULL AS erased
       FROM outbox_commands WHERE command_type = 'neo_task_wake' AND tenant_id = $1`, [doomed.workspaceId]);
    assert.equal(commands.length, 4);
    for (const command of commands) {
      assert.ok(["completed", "cancelled"].includes(command.status), command.status);
      assert.deepEqual([command.canonical_payload_json, command.response_json, command.erased], ["{}", null, true]);
    }
    assert.equal(commands.find(({ id }) => id === claimed!.id)?.status, "cancelled");
    assert.equal(await ingress(db, issue(reply)), "refused");
    assert.deepEqual(await sweepNeoTaskWakes(db, late), { queued: 0, failures: 0 });
    const running = await getNeoTaskWake(db, kept, survivor.id, late);
    assert.deepEqual([running?.status, running?.lastOutcome], ["exhausted", "ready"]);
  });
});
