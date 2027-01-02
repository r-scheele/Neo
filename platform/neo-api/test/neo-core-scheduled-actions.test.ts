import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createAppServer } from "../src/entry/dev-server";
import { compileNeoApplicationDefinition } from "../src/neo-core/application-definition";
import { NEO_FOOTBALL_COMPETITION_EXAMPLE, NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import {
  createNeoApplicationDraft, loadNeoApplicationDefinitionVersion, previewNeoApplicationDefinition, publishNeoApplicationDefinition,
} from "../src/neo-core/application-lifecycle";
import {
  closeNeoProgrammeFromScheduledAction, createProgrammeInstance, createProgrammeSubmission, getProgrammeInstance,
  decideProgrammeCapacityChange, proposeProgrammeCapacityChange, recordProgrammePaymentEvent, transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus,
} from "../src/neo-core/programme-runtime";
import { createNeoFormDraft, savePublicNeoFormDraft, submitPublicNeoFormDraft } from "../src/neo-core/form-drafts";
import { issueNeoPublicAccessToken } from "../src/neo-core/public-access";
import { buildNeoScheduledOutboxHandler, recordNeoScheduleEvent } from "../src/neo-core/scheduled-actions";
import { archiveNeoWorkspace, createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import {
  claimNextOutboxCommand, enqueueOutboxCommand, getOutboxCommand, NEO_SCHEDULED_COMMAND, runDurableWorkerOnce, TransientProviderError,
  type OutboxCommand, type ScheduledOutboxHandler,
} from "../src/shared/durable-queue";

test("missing-document reminders read uploads even when the application form omits the question", async () => {
  const db = openDatabase(testPostgresDatabaseUrl(), {
    schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true,
  });
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348014600009", name: "Programme Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Document Intake", environment: "test" });
    const actor = { actorUserId: user.id, workspaceId: workspace.id };
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.records[0]!.fields.push({ key: "permission_letter", label: "Permission letter", type: "file_upload",
      required: false, allowedMimeTypes: ["application/pdf"] });
    definition.scheduledActions = [{
      key: "missing_letter", trigger: { type: "after_submission" },
      action: { type: "notify", capability: "notifications" },
      guard: { type: "missing_document_answer", fieldKey: "permission_letter" },
    }];
    const now = new Date(Date.now() - 1_000).toISOString();
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "intake", name: "Intake", definition, now });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256, now });
    const instance = await createProgrammeInstance(db, { ...application, key: "term", name: "Term", now });
    const programme = { ...actor, instanceId: instance.id, now };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
    const present = await createProgrammeSubmission(db, { ...programme, kind: "application", answers: { permission_letter: "upload-ref-1" } });
    const missing = await createProgrammeSubmission(db, { ...programme, kind: "application" });
    for (const submission of [present, missing]) {
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: submission.id, to: "submitted", now });
    }
    const formScope = { workspaceId: workspace.id, instanceId: instance.id };
    const form = await createNeoFormDraft(db, actor.actorUserId, { ...formScope, formKey: "student_registration" });
    const grant = await issueNeoPublicAccessToken(db, {
      ...actor, scopeType: "submission", scopeRef: form.submissionId, capabilities: ["form.submit"],
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    const publicDraft = { ...formScope, submissionId: form.submissionId, token: grant.token };
    const saved = await savePublicNeoFormDraft(db, {
      ...publicDraft, expectedRevision: form.revision,
      answers: { student_details: {
        student_name: "Tomi Ade", guardian_phone: "+2348014600991", student_identifier: "NEO-ACAD-000027", programme: "senior",
      } },
    });
    const submitted = await submitPublicNeoFormDraft(db, { ...publicDraft, expectedRevision: saved.revision });
    const handedOff: string[] = [];
    const scheduledOutbox = buildNeoScheduledOutboxHandler({
      closeProgramme: closeNeoProgrammeFromScheduledAction,
      handoff: async (_tx, input) => { handedOff.push(input.submissionId); },
    });
    const handlers = { inbox: () => undefined, outbox: () => undefined, scheduledOutbox };
    const outcomes: Array<string | undefined> = [];
    const due = new Date(Math.max(Date.parse(now), Date.parse(submitted.submittedAt))).toISOString();
    for (let run = 0; run < 3; run++) {
      const result = await runDurableWorkerOnce(db, handlers, { now: due });
      outcomes.push((result.outbox?.response as { outcome: string } | undefined)?.outcome);
    }
    assert.deepEqual(handedOff.sort(), [missing.id, form.submissionId].sort());
    assert.deepEqual(outcomes.sort(), ["condition_false", "handed_off", "handed_off"]);
  } finally {
    await db.close();
  }
});

test("scheduled outbox work survives a stale claim and hands off once to concurrent workers", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let worker: AppDatabase | undefined;
  try {
    await runMigrations(db);
    worker = openDatabase(testPostgresDatabaseUrl(), { schema });
    await worker.query("SELECT 1");
    const owner = await createUser(db, { phoneNumber: "+2348014600002", name: "Registration Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Tournament Office", environment: "test" });
    const manager = { workspaceId: workspace.id, actorUserId: owner.id };
    const draft = await createNeoApplicationDraft(db, {
      ...manager, key: "tournament", name: "Tournament", definition: NEO_FOOTBALL_COMPETITION_EXAMPLE,
    });
    const ref = { ...manager, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, ref);
    const published = await publishNeoApplicationDefinition(db, { ...ref, expectedDigest: preview.digestSha256 });
    const instance = await createProgrammeInstance(db, { ...ref, key: "tournament", name: "Tournament" });
    const settledAt = "2030-02-17T16:00:00.000Z";
    const event = { type: "deadline_changed" as const, revision: 1, now: settledAt, closesAt: "2030-02-17T17:00:00.000Z" };
    const scope = { workspaceId: workspace.id, instanceId: instance.id, versionId: published.version.id, timeZone: instance.timeZone, definition: published.version.definition };
    await recordNeoScheduleEvent(db, scope, event);
    await recordNeoScheduleEvent(db, scope, event);
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM neo_scheduled_actions WHERE workspace_id = $1", [workspace.id]), { count: 1 });

    await db.execute("CREATE TABLE test_schedule_handoffs (command_id TEXT PRIMARY KEY)");
    const handlers = { inbox: () => undefined, outbox: () => { throw new Error("Scheduled work must use the transactional handler."); } };
    const scheduledOutbox: ScheduledOutboxHandler = {
      lockScope: async (tx) => {
        await tx.queryOne("SELECT id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [workspace.id, instance.id]);
      },
      execute: async (tx, command) => {
        await tx.execute("INSERT INTO test_schedule_handoffs (command_id) VALUES ($1)", [command.id]);
        return { accepted: true };
      },
      recordFailure: async () => { throw new Error("Unexpected scheduled failure."); },
    };
    assert.equal((await runDurableWorkerOnce(db, { ...handlers, scheduledOutbox }, { now: settledAt })).outbox, undefined);
    assert.equal((await runDurableWorkerOnce(db, handlers, { now: event.closesAt })).outbox, undefined);

    const abandoned = await claimNextOutboxCommand(db, "same-worker", { now: event.closesAt, leaseMs: 10, includeScheduledActions: true });
    assert.equal(abandoned?.attempts, 1);
    assert.equal(abandoned?.tenantId, workspace.id);
    assert.ok(abandoned?.leaseOwner?.startsWith("same-worker:"));
    const recovered = await Promise.all([db, worker].map((connection) => runDurableWorkerOnce(
      connection, { ...handlers, scheduledOutbox }, { workerId: "same-worker", now: "2030-02-17T17:00:00.011Z" },
    )));
    assert.equal(recovered.filter(({ outbox }) => outbox?.status === "completed").length, 1);
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM test_schedule_handoffs"), { count: 1 });

    const heldUntil = "2030-02-17T17:02:00.000Z";
    await recordNeoScheduleEvent(db, scope, { ...event, revision: 2, closesAt: heldUntil });
    let claimed!: () => void;
    let release!: () => void;
    let replacementClaimed!: () => void;
    let releaseReplacement!: () => void;
    const claimReached = new Promise<void>((resolve) => { claimed = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const replacementReached = new Promise<void>((resolve) => { replacementClaimed = resolve; });
    const replacementHold = new Promise<void>((resolve) => { releaseReplacement = resolve; });
    const stopped = runDurableWorkerOnce(db, {
      ...handlers, scheduledOutbox: {
        ...scheduledOutbox,
        lockScope: async (tx, command) => {
          claimed();
          await hold;
          await scheduledOutbox.lockScope(tx, command);
        },
      },
    }, { workerId: "same-worker", now: heldUntil });
    let replacement: ReturnType<typeof runDurableWorkerOnce> | undefined;
    try {
      await claimReached;
      assert.equal((await runDurableWorkerOnce(worker, { ...handlers, scheduledOutbox }, {
        workerId: "same-worker", now: "2030-02-17T17:02:29.999Z",
      })).outbox, undefined);
      replacement = runDurableWorkerOnce(worker, {
        ...handlers, scheduledOutbox: {
          ...scheduledOutbox,
          lockScope: async (tx, command) => {
            replacementClaimed();
            await replacementHold;
            await scheduledOutbox.lockScope(tx, command);
          },
        },
      }, {
        workerId: "same-worker", now: "2030-02-17T17:02:30.000Z",
      });
      await replacementReached;
      release();
      assert.equal((await stopped).outbox?.status, "processing");
      assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM test_schedule_handoffs"), { count: 1 });
    } finally {
      release();
      releaseReplacement();
      await stopped;
    }
    assert.equal((await replacement)?.outbox?.status, "completed");
    assert.deepEqual(await worker.queryOne("SELECT COUNT(*) AS count FROM test_schedule_handoffs"), { count: 2 });

    const rollbackAt = "2030-02-17T17:03:00.000Z";
    await recordNeoScheduleEvent(db, scope, { ...event, revision: 3, closesAt: rollbackAt });
    const interruptedHandler: ScheduledOutboxHandler = {
      ...scheduledOutbox,
      execute: async (tx, command, now) => {
        await scheduledOutbox.execute(tx, command, now);
        throw new TransientProviderError("Synthetic failure after staging the receipt.");
      },
      recordFailure: async () => undefined,
    };
    const rolledBack = await runDurableWorkerOnce(db, { ...handlers, scheduledOutbox: interruptedHandler }, { now: rollbackAt });
    assert.equal(rolledBack.outbox?.status, "retry");
    assert.deepEqual(await worker.queryOne("SELECT COUNT(*) AS count FROM test_schedule_handoffs"), { count: 2 });
    assert.equal((await runDurableWorkerOnce(worker, { ...handlers, scheduledOutbox }, { now: rollbackAt })).outbox, undefined);
    const retried = await runDurableWorkerOnce(worker, { ...handlers, scheduledOutbox }, { now: rolledBack.outbox!.nextAttemptAt });
    assert.equal(retried.outbox?.status, "completed");
    assert.equal((await runDurableWorkerOnce(db, { ...handlers, scheduledOutbox }, { now: "2030-02-17T17:04:00.000Z" })).outbox, undefined);
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM test_schedule_handoffs"), { count: 3 });
    let attemptAt = "2030-02-17T17:05:00.000Z";
    await recordNeoScheduleEvent(db, scope, { ...event, revision: 4, closesAt: attemptAt });
    for (let attempt = 1; attempt <= 4; attempt++) {
      const result = await runDurableWorkerOnce(worker, { ...handlers, scheduledOutbox: interruptedHandler }, { now: attemptAt });
      assert.equal(result.outbox?.attempts, attempt);
      assert.equal(result.outbox?.status, attempt < 4 ? "retry" : "dead_letter");
      attemptAt = result.outbox!.nextAttemptAt;
    }
    assert.equal((await runDurableWorkerOnce(worker, { ...handlers, scheduledOutbox }, { now: "2030-02-17T19:00:00.000Z" })).outbox, undefined);
    assert.deepEqual(await worker.queryOne("SELECT COUNT(*) AS count FROM test_schedule_handoffs"), { count: 3 });

    const closeAt = "2030-02-17T20:00:00.000Z";
    const manual = await createProgrammeInstance(db, { ...ref, key: "manual-close", name: "Manual close" });
    const programme = { ...manager, instanceId: manual.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open", closesAt: closeAt, now: "2030-02-17T19:00:00.000Z" });
    const closingClaim = await claimNextOutboxCommand(db, "closing-worker", { now: closeAt, includeScheduledActions: true });
    assert.equal(closingClaim?.status, "processing");
    await transitionProgrammeInstanceStatus(worker, { ...programme, to: "closed", now: closeAt });
    assert.deepEqual(await db.queryOne("SELECT status, lease_owner FROM outbox_commands WHERE id = $1", [closingClaim?.id]), {
      status: "cancelled", lease_owner: null,
    });
    assert.equal((await runDurableWorkerOnce(db, { ...handlers, scheduledOutbox }, { now: "2030-02-17T20:01:00.000Z" })).outbox, undefined);
  } finally {
    await worker?.close();
    await db.close();
  }
});

test("a saturated workspace defers its next reminder and leaves another workspace runnable", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let worker: AppDatabase | undefined;
  try {
    await runMigrations(db);
    worker = openDatabase(testPostgresDatabaseUrl(), { schema });
    await worker.query("SELECT 1");
    await db.execute("CREATE TABLE test_rate_handoffs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL)");
    const owner = await createUser(db, { phoneNumber: "+2348014600007", name: "Programme Lead", roles: ["merchant_owner"] });
    const now = "2030-04-01T12:00:00.000Z";
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.scheduledActions = [{
      key: "confirmation", trigger: { type: "after_submission" }, action: { type: "notify", capability: "notifications" },
    }];
    const enqueue = async (name: string, count: number) => {
      const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name, environment: "test" });
      const actor = { workspaceId: workspace.id, actorUserId: owner.id };
      const draft = await createNeoApplicationDraft(db, { ...actor, key: "intake", name: "Intake", definition, now });
      const application = { ...actor, definitionId: draft.id };
      const preview = await previewNeoApplicationDefinition(db, application);
      await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256, now });
      const programmes = [];
      for (const key of count > 1 ? ["first_term", "second_term"] : ["first_term"]) {
        const instance = await createProgrammeInstance(db, { ...application, key, name: "Term", now });
        const programme = { ...actor, instanceId: instance.id, now };
        await transitionProgrammeInstanceStatus(db, { ...programme, to: "open" });
        programmes.push(programme);
      }
      for (let index = 0; index < count; index++) {
        const programme = programmes[index % programmes.length]!;
        const submission = await createProgrammeSubmission(db, { ...programme, kind: "application" });
        await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: submission.id, to: "submitted", now });
      }
      return workspace.id;
    };
    const busyWorkspace = await enqueue("Busy intake", 61);
    const quietWorkspace = await enqueue("Quiet intake", 1);
    const handlers = {
      scheduledOutbox: buildNeoScheduledOutboxHandler({
        closeProgramme: closeNeoProgrammeFromScheduledAction,
        handoff: async (tx, { idempotencyKey, workspaceId }) => {
          await tx.execute("INSERT INTO test_rate_handoffs VALUES ($1, $2)", [idempotencyKey, workspaceId]);
        },
      }),
      inbox: () => undefined, outbox: () => undefined,
    };
    for (let index = 0; index < 31; index++) {
      await Promise.all([db, worker].map((connection) => runDurableWorkerOnce(connection, handlers, { now })));
    }
    const count = (workspaceId: string) => db.queryOne("SELECT COUNT(*) AS count FROM test_rate_handoffs WHERE workspace_id = $1", [workspaceId]);
    assert.deepEqual(await count(busyWorkspace), { count: 60 });
    assert.deepEqual(await count(quietWorkspace), { count: 1 });
    assert.deepEqual(await db.query(
      "SELECT attempts, next_attempt_at FROM outbox_commands WHERE tenant_id = $1 AND command_type = $2 AND status = 'pending'",
      [busyWorkspace, NEO_SCHEDULED_COMMAND],
    ), [{ attempts: 0, next_attempt_at: "2030-04-01T12:01:00.000Z" }]);
    await runDurableWorkerOnce(worker, handlers, { now: "2030-04-01T12:01:00.000Z" });
    assert.deepEqual(await count(busyWorkspace), { count: 61 });
  } finally {
    await worker?.close();
    await db.close();
  }
});

test("a real reminder survives producer and consumer restarts and resuming preserves the deadline retry", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let producer: AppDatabase | undefined;
  let worker: AppDatabase | undefined;
  try {
    await runMigrations(db);
    await db.execute("CREATE TABLE test_restart_handoffs (id TEXT PRIMARY KEY)");
    producer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const user = await createUser(producer, { phoneNumber: "+2348014600008", name: "Programme Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(producer, { actorUserId: user.id, name: "October Programme", environment: "test" });
    const foreign = await createNeoWorkspace(producer, { actorUserId: user.id, name: "Foreign Programme", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: user.id };
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.scheduledActions = [
      { key: "reminder", trigger: { type: "after_submission", offsetDays: 1 }, action: { type: "notify", capability: "notifications" } },
      { key: "deadline", trigger: { type: "before_deadline" }, action: { type: "close_registration" } },
    ];
    const first = "2030-11-02T07:30:00.000Z";
    const due = "2030-11-03T07:30:00.000Z";
    const closesAt = "2030-11-04T07:30:00.000Z";
    const draft = await createNeoApplicationDraft(producer, { ...actor, key: "intake", name: "Intake", definition, now: first });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(producer, application);
    const published = await publishNeoApplicationDefinition(producer, { ...application, expectedDigest: preview.digestSha256, now: first });
    const instance = await createProgrammeInstance(producer, { ...application, key: "term", name: "Term", timeZone: "America/New_York", now: first });
    const programme = { ...actor, instanceId: instance.id };
    await transitionProgrammeInstanceStatus(producer, { ...programme, to: "open", closesAt, now: first });
    const submission = await createProgrammeSubmission(producer, { ...programme, kind: "application", now: first });
    await transitionProgrammeSubmissionStatus(producer, { ...actor, submissionId: submission.id, to: "submitted", now: first });
    await producer.close();
    producer = undefined;

    worker = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const stored = await worker.queryOne<{ id: string; outbox_id: string; due_at: string; version_id: string }>(
      "SELECT id, outbox_id, due_at, version_id FROM neo_scheduled_actions WHERE workspace_id = $1 AND submission_id = $2", [workspace.id, submission.id],
    );
    assert.ok(stored);
    assert.equal(stored.due_at, due);
    assert.equal(stored.version_id, published.version.id);
    await assert.rejects(worker.execute("UPDATE neo_scheduled_actions SET version_id = $1 WHERE id = $2", [randomUUID(), stored.id]), { code: "23503" });
    const scheduledOutbox = buildNeoScheduledOutboxHandler({
      closeProgramme: closeNeoProgrammeFromScheduledAction,
      handoff: async (tx, { idempotencyKey }) => { await tx.execute("INSERT INTO test_restart_handoffs VALUES ($1)", [idempotencyKey]); },
    });
    const command = await getOutboxCommand(worker, stored.outbox_id);
    await assert.rejects(scheduledOutbox.execute(worker, { ...command, tenantId: foreign.id }, due), /scheduled action is unavailable/i);
    await assert.rejects(scheduledOutbox.execute(worker, { ...command, id: randomUUID() }, due), /scheduled action is unavailable/i);
    const handlers = { inbox: () => undefined, outbox: () => undefined, scheduledOutbox };
    assert.equal((await runDurableWorkerOnce(worker, handlers, { now: "2030-11-03T07:29:59.999Z" })).outbox, undefined);
    assert.deepEqual((await runDurableWorkerOnce(worker, handlers, { now: due })).outbox?.response, { outcome: "handed_off" });
    await worker.close();
    worker = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    assert.equal((await runDurableWorkerOnce(worker, handlers, { now: due })).outbox, undefined);
    assert.deepEqual(await worker.queryOne("SELECT COUNT(*) AS count FROM test_restart_handoffs"), { count: 1 });
    assert.deepEqual(await worker.queryOne(
      "SELECT COUNT(*) AS count FROM neo_workspace_audit_events WHERE subject_id = $1 AND action = 'neo.schedule.evaluated' AND metadata_json::jsonb ->> 'outcome' = 'handed_off'",
      [stored.id],
    ), { count: 1 });

    await transitionProgrammeInstanceStatus(worker, { ...programme, to: "paused", now: due });
    const transientClose = {
      ...handlers, scheduledOutbox: buildNeoScheduledOutboxHandler({
        closeProgramme: async () => { throw new TransientProviderError("Synthetic database interruption."); },
      }),
    };
    const initialRetry = (await runDurableWorkerOnce(worker, transientClose, { now: closesAt })).outbox;
    assert.equal(initialRetry?.status, "retry");
    await transitionProgrammeInstanceStatus(worker, { ...programme, to: "open", now: closesAt });
    const retry = await getOutboxCommand(worker, initialRetry!.id);
    assert.deepEqual([retry.status, retry.attempts, retry.nextAttemptAt], ["retry", 1, initialRetry!.nextAttemptAt]);
    assert.deepEqual(await worker.queryOne(
      "SELECT COUNT(*) AS count FROM neo_scheduled_actions WHERE workspace_id = $1 AND instance_id = $2 AND rule_key = 'deadline'",
      [workspace.id, instance.id],
    ), { count: 1 });
    const changed = "2030-11-05T07:30:00.000Z";
    await transitionProgrammeInstanceStatus(worker, { ...programme, to: "open", closesAt: changed, now: closesAt });
    assert.equal((await getOutboxCommand(worker, retry.id)).status, "cancelled");
    assert.deepEqual((await runDurableWorkerOnce(worker, handlers, { now: changed })).outbox?.response, { outcome: "registration_closed" });

    const nextDue = "2030-11-06T07:30:00.000Z";
    const nextDeadline = "2030-11-07T07:30:00.000Z";
    const startIntake = async (key: string) => {
      const next = await createProgrammeInstance(db, { ...application, key, name: "Later intake", now: changed });
      const nextProgramme = { ...actor, instanceId: next.id };
      await transitionProgrammeInstanceStatus(db, { ...nextProgramme, to: "open", closesAt: nextDeadline, now: changed });
      const applicant = await createProgrammeSubmission(db, { ...nextProgramme, kind: "application", now: changed });
      await transitionProgrammeSubmissionStatus(db, { ...actor, submissionId: applicant.id, to: "submitted", now: changed });
      return nextProgramme;
    };
    const toArchive = await startIntake("archive_claim");
    let reached!: () => void;
    let release!: () => void;
    const claiming = new Promise<void>((resolve) => { reached = resolve; });
    const parked = new Promise<void>((resolve) => { release = resolve; });
    const inFlight = runDurableWorkerOnce(worker, {
      ...handlers, scheduledOutbox: {
        ...scheduledOutbox,
        lockScope: async (tx, command) => {
          reached();
          await parked;
          await scheduledOutbox.lockScope(tx, command);
        },
      },
    }, { now: nextDue });
    try {
      await claiming;
      await transitionProgrammeInstanceStatus(db, { ...toArchive, to: "archived", now: nextDue });
    } finally {
      release();
    }
    assert.equal((await inFlight).outbox?.status, "cancelled");
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM test_restart_handoffs"), { count: 1 });

    const uncertain = await startIntake("terminal_retry");
    const terminalHandler = {
      ...handlers, scheduledOutbox: buildNeoScheduledOutboxHandler({
        closeProgramme: closeNeoProgrammeFromScheduledAction,
        handoff: async () => { throw new TransientProviderError("Synthetic handoff interruption."); },
      }),
    };
    let attemptAt = nextDue;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const processed: OutboxCommand | undefined = (await runDurableWorkerOnce(worker, terminalHandler, { now: attemptAt })).outbox;
      assert.equal(processed?.attempts, attempt);
      assert.equal(processed?.status, attempt === 4 ? "dead_letter" : "retry");
      attemptAt = processed!.nextAttemptAt;
    }
    assert.equal((await runDurableWorkerOnce(worker, terminalHandler, { now: attemptAt })).outbox, undefined);
    assert.deepEqual(await worker.queryOne(
      `SELECT COUNT(*) AS count FROM neo_workspace_audit_events audit JOIN neo_scheduled_actions action ON action.id = audit.subject_id
       WHERE action.workspace_id = $1 AND action.instance_id = $2 AND audit.action = 'neo.schedule.evaluated'
         AND audit.metadata_json::jsonb ->> 'outcome' = 'failed'`, [workspace.id, uncertain.instanceId],
    ), { count: 1 });

    const abandoned = await startIntake("expired_claim");
    let actionId: string | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const claim = await claimNextOutboxCommand(db, "expired-worker", {
        now: new Date(Date.parse(nextDue) + attempt).toISOString(), leaseMs: 1, includeScheduledActions: true,
      });
      assert.equal(claim?.attempts, attempt + 1);
      actionId = claim?.actionId ?? null;
    }
    const afterExpiry = new Date(Date.parse(nextDue) + 4).toISOString();
    assert.equal((await runDurableWorkerOnce(worker, handlers, { now: afterExpiry })).outbox?.status, "dead_letter");
    assert.equal((await runDurableWorkerOnce(worker, handlers, { now: afterExpiry })).outbox, undefined);
    assert.deepEqual(await worker.queryOne(
      `SELECT COUNT(*) AS count FROM neo_workspace_audit_events audit JOIN neo_scheduled_actions action ON action.id = audit.subject_id
       WHERE action.id = $1 AND action.instance_id = $2 AND audit.action = 'neo.schedule.evaluated'
         AND audit.metadata_json::jsonb ->> 'outcome' = 'failed'`, [actionId, abandoned.instanceId],
    ), { count: 1 });

    const recoverable = await startIntake("rolled_back_handoff");
    const failAfterEffect = {
      ...handlers,
      scheduledOutbox: {
        ...scheduledOutbox,
        execute: async (...args: Parameters<typeof scheduledOutbox.execute>) => {
          await scheduledOutbox.execute(...args);
          throw new TransientProviderError("Synthetic rollback after handoff and audit.");
        },
      },
    };
    const rollback = (await runDurableWorkerOnce(worker, failAfterEffect, { now: nextDue })).outbox;
    assert.equal(rollback?.status, "retry");
    const handoffAudits = () => worker!.queryOne(
      `SELECT COUNT(*) AS count FROM neo_workspace_audit_events audit JOIN neo_scheduled_actions action ON action.id = audit.subject_id
       WHERE action.instance_id = $1 AND audit.action = 'neo.schedule.evaluated'
         AND audit.metadata_json::jsonb ->> 'outcome' = 'handed_off'`, [recoverable.instanceId],
    );
    assert.deepEqual(await handoffAudits(), { count: 0 });
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM test_restart_handoffs"), { count: 1 });
    assert.deepEqual((await runDurableWorkerOnce(worker, handlers, { now: rollback!.nextAttemptAt })).outbox?.response, { outcome: "handed_off" });
    assert.deepEqual(await handoffAudits(), { count: 1 });
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM test_restart_handoffs"), { count: 2 });
  } finally {
    await producer?.close();
    await worker?.close();
    await db.close();
  }
});

test("a scheduled outbox claim that expired on its final attempt becomes terminal without an effect", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    const now = "2030-02-17T17:00:00.000Z";
    const queued = await enqueueOutboxCommand(db, {
      commandType: NEO_SCHEDULED_COMMAND, aggregateType: "neo_scheduled_action", aggregateId: "test-action",
      idempotencyKey: "test-exhausted-scheduled-action", orderingSequence: 0, provider: "internal", now, maxAttempts: 1, payload: {},
    });
    await claimNextOutboxCommand(db, "worker-restart", { now, leaseMs: 10, includeScheduledActions: true });
    let executionCount = 0;
    const recordedFailures: string[] = [];
    const recovered = await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: () => undefined,
      scheduledOutbox: {
        lockScope: async () => undefined,
        execute: async () => { executionCount += 1; },
        recordFailure: async (_tx, command) => { recordedFailures.push(command.id); },
      },
    }, { now: "2030-02-17T17:00:00.011Z" });
    assert.equal(recovered.outbox?.status, "dead_letter");
    assert.equal(recovered.outbox?.attempts, 1);
    assert.equal(executionCount, 0);
    assert.deepEqual(recordedFailures, [queued.command.id]);
  } finally {
    await db.close();
  }
});

test("paused approvals and payments persist, current stages control notices, and unallocated payments hold both equal-offset reminders", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let worker: AppDatabase | undefined;
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348014600005", name: "Admissions Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Admissions", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: user.id };
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    const instalments = definition.payments.rules[0]!.instalments!;
    instalments[0]!.key = "z_first";
    instalments[1]!.key = "a_first";
    instalments[1]!.dueOffsetDays = 0;
    definition.scheduledActions.push(
      { key: "stage_notice", trigger: { type: "on_stage", stageKey: "submitted", offsetDays: 1 }, action: { type: "notify", capability: "notifications" } },
      { key: "confirmation", trigger: { type: "after_submission", offsetDays: 1 }, action: { type: "notify", capability: "notifications" } },
      { key: "approval_notice", trigger: { type: "on_stage", stageKey: "approved", offsetDays: 1 }, action: { type: "notify", capability: "notifications" } },
      { key: "payment_notice", trigger: { type: "on_payment_verified" }, action: { type: "notify", capability: "notifications" } },
    );
    const first = "2030-11-02T05:30:00.000Z";
    const oneDayLater = "2030-11-03T05:30:00.000Z";
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "admissions", name: "Admissions", definition, now: first });
    const application = { ...actor, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, application);
    await publishNeoApplicationDefinition(db, { ...application, expectedDigest: preview.digestSha256, now: first });
    const instance = await createProgrammeInstance(db, { ...application, key: "intake", name: "Intake", now: first, timeZone: "America/New_York" });
    const programme = { ...actor, instanceId: instance.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open", now: first });
    const saved = await createProgrammeSubmission(db, { ...programme, kind: "application", now: first });
    const subject = { ...actor, submissionId: saved.id, now: first };
    await transitionProgrammeSubmissionStatus(db, { ...subject, to: "submitted" });
    const payment = { ...subject, instanceId: instance.id, status: "verified" as const, currency: definition.payments.currency };
    await recordProgrammePaymentEvent(db, { ...payment, providerEventKey: "part-payment", amountMinorUnits: instalments[0]!.amountMinorUnits });
    await db.execute("CREATE TABLE test_notice_handoffs (id TEXT PRIMARY KEY, rule_key TEXT NOT NULL)");
    const handlers = {
      scheduledOutbox: buildNeoScheduledOutboxHandler({
        closeProgramme: closeNeoProgrammeFromScheduledAction,
        handoff: async (tx, { idempotencyKey, ruleKey }) => {
          await tx.execute("INSERT INTO test_notice_handoffs VALUES ($1, $2)", [idempotencyKey, ruleKey]);
        },
      }),
      inbox: () => undefined, outbox: () => undefined,
    };
    for (let index = 0; index < 2; index++) await runDurableWorkerOnce(db, handlers, { now: first });
    assert.deepEqual(await db.query(
      `SELECT action.instalment_key, command.response_json::jsonb ->> 'outcome' AS outcome
       FROM neo_scheduled_actions action JOIN outbox_commands command ON command.id = action.outbox_id
       WHERE action.submission_id = $1 AND action.instalment_key IN ('a_first', 'z_first') ORDER BY action.instalment_key`,
      [saved.id],
    ), [{ instalment_key: "a_first", outcome: "payment_reconciliation_required" }, { instalment_key: "z_first", outcome: "payment_reconciliation_required" }]);

    await transitionProgrammeInstanceStatus(db, { ...programme, to: "paused", now: first });
    await transitionProgrammeSubmissionStatus(db, { ...subject, to: "under_review" });
    await transitionProgrammeSubmissionStatus(db, { ...subject, to: "approved" });
    const finalPayment = { ...payment, providerEventKey: "final-payment", amountMinorUnits: 10_000_000 };
    await recordProgrammePaymentEvent(db, finalPayment);
    assert.equal((await recordProgrammePaymentEvent(db, finalPayment)).duplicate, true);
    const paused = (await runDurableWorkerOnce(db, handlers, { now: first })).outbox;
    assert.equal(paused?.status, "pending");
    assert.equal(paused?.nextAttemptAt, "2030-11-02T05:31:00.000Z");
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open", now: oneDayLater });
    worker = openDatabase(testPostgresDatabaseUrl(), { schema });
    for (let index = 0; index < 4; index++) await runDurableWorkerOnce(worker, handlers, { now: oneDayLater });
    assert.deepEqual(await worker.query(
      `SELECT action.rule_key, command.response_json::jsonb ->> 'outcome' AS outcome
       FROM neo_scheduled_actions action JOIN outbox_commands command ON command.id = action.outbox_id
       WHERE action.submission_id = $1 AND action.instalment_key IS NULL ORDER BY action.rule_key`, [saved.id],
    ), [
      { rule_key: "approval_notice", outcome: "handed_off" }, { rule_key: "confirmation", outcome: "handed_off" },
      { rule_key: "payment_notice", outcome: "handed_off" }, { rule_key: "stage_notice", outcome: "condition_false" },
    ]);
    assert.deepEqual(await worker.queryOne(
      "SELECT due_at FROM neo_scheduled_actions WHERE submission_id = $1 AND instalment_key = 'third'", [saved.id],
    ), { due_at: "2030-12-29T05:30:00.000Z" });
  } finally {
    await worker?.close();
    await db.close();
  }
});

test("opening a legacy deadline definition preserves its digest and audits the unsupported rule", async () => {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348014600006", name: "Intake Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Legacy Intake", environment: "test" });
    const actor = { workspaceId: workspace.id, actorUserId: owner.id };
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.scheduledActions = [{
      key: "old_deadline", trigger: { type: "before_deadline", offsetDays: 2 },
      action: { type: "notify", capability: "notifications" },
    }];
    const compiled = compileNeoApplicationDefinition(definition);
    const draft = await createNeoApplicationDraft(db, { ...actor, key: "legacy", name: "Legacy Intake", definition });
    const versionId = randomUUID();
    const now = "2030-04-01T12:00:00.000Z";
    await db.execute(
      `INSERT INTO neo_application_definition_versions
       (id, workspace_id, definition_id, version_number, contract_version, digest_sha256, definition_json, published_by_user_id, published_at)
       VALUES ($1, $2, $3, 1, 1, $4, $5, $6, $7)`,
      [versionId, workspace.id, draft.id, compiled.digestSha256, compiled.canonicalJson, owner.id, now],
    );
    await db.execute("UPDATE neo_application_definitions SET latest_version_id = $1 WHERE workspace_id = $2 AND id = $3",
      [versionId, workspace.id, draft.id]);
    const instance = await createProgrammeInstance(db, { ...actor, definitionId: draft.id, key: "legacy", name: "Legacy Intake", now });
    await transitionProgrammeInstanceStatus(db, { ...actor, instanceId: instance.id, to: "open", now });
    const replayed = await loadNeoApplicationDefinitionVersion(db, { workspaceId: workspace.id, versionId });
    assert.equal(replayed.compiled.canonicalJson, compiled.canonicalJson);
    assert.equal(replayed.compiled.digestSha256, compiled.digestSha256);
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM neo_scheduled_actions WHERE instance_id = $1", [instance.id]), { count: 0 });
    assert.deepEqual(await db.query(
      "SELECT metadata_json::jsonb ->> 'ruleKey' AS rule_key FROM neo_workspace_audit_events WHERE subject_id = $1 AND action = 'neo.schedule.unsupported_rule'",
      [instance.id],
    ), [{ rule_key: "old_deadline" }]);
  } finally {
    await db.close();
  }
});

test("programme events schedule reminders, verified payment, guarded closure and cancellation", async (t) => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let worker: AppDatabase | undefined;
  try {
    await runMigrations(db);
    worker = openDatabase(testPostgresDatabaseUrl(), { schema });
    await worker.query("SELECT 1");
    await db.execute("CREATE TABLE test_neo_handoffs (id TEXT PRIMARY KEY, rule_key TEXT NOT NULL)");
    const owner = await createUser(db, { phoneNumber: "+2348014600003", name: "Academy Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Training Office", environment: "test" });
    const manager = { workspaceId: workspace.id, actorUserId: owner.id };
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.scheduledActions.push(
      { key: "notice", trigger: { type: "after_submission" }, action: { type: "notify", capability: "notifications" } },
      { key: "paid", trigger: { type: "on_payment_verified" }, action: { type: "notify", capability: "notifications" } },
      { key: "deadline", trigger: { type: "before_deadline" }, action: { type: "close_registration" } },
    );
    definition.records[0]!.fields.push({
      key: "permission_letter", label: "Permission letter", type: "file_upload", required: false, allowedMimeTypes: ["application/pdf"],
    });
    definition.forms[0]!.sections.push({ key: "permissions", repeatable: { min: 2, max: 2 }, fields: ["permission_letter"] });
    definition.scheduledActions.push(
      { key: "missing_permission", trigger: { type: "after_submission" },
        guard: { type: "missing_document_answer", fieldKey: "permission_letter" },
        action: { type: "notify", capability: "notifications" } },
      { key: "review_notice", trigger: { type: "on_stage", stageKey: "under_review" }, action: { type: "notify", capability: "notifications" } },
    );
    const initial = new Date(Date.now() - 60_000).toISOString();
    const draft = await createNeoApplicationDraft(db, { ...manager, key: "academy", name: "Academy", definition, now: initial });
    const ref = { ...manager, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, ref);
    await publishNeoApplicationDefinition(db, { ...ref, expectedDigest: preview.digestSha256, now: initial });
    const instance = await createProgrammeInstance(db, { ...ref, key: "academy", name: "Academy", timeZone: "America/New_York", now: initial });
    assert.equal(instance.timeZone, "America/New_York");
    const programme = { ...manager, instanceId: instance.id };
    await assert.rejects(transitionProgrammeInstanceStatus(db, {
      ...programme, to: "open", now: initial, closesAt: "2030-11-03T01:30:00",
    }), { code: "invalid_input" });
    await assert.rejects(transitionProgrammeInstanceStatus(db, { ...programme, to: "open", now: initial }), { code: "invalid_input" });
    await assert.rejects(transitionProgrammeInstanceStatus(db, {
      ...programme, to: "open", now: initial, closesAt: "2030-03-10T02:30:00-05:00",
    }), { code: "invalid_input" });
    const opened = await transitionProgrammeInstanceStatus(db, {
      ...programme, to: "open", now: initial, closesAt: "2030-11-03T01:30:00-04:00",
    });
    assert.equal(opened.closesAt, "2030-11-03T05:30:00.000Z");
    const updated = await transitionProgrammeInstanceStatus(db, {
      ...programme, to: "open", now: initial, closesAt: "2030-11-03T01:30:00-05:00",
    });
    assert.equal(updated.closesAt, "2030-11-03T06:30:00.000Z");
    const exactDeadline = new Date(Date.now() + 600_000).toISOString();
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open", now: initial, closesAt: exactDeadline });
    const form = await createNeoFormDraft(db, owner.id, { ...programme, formKey: definition.forms[0]!.key });
    const link = await issueNeoPublicAccessToken(db, {
      ...manager, scopeType: "submission", scopeRef: form.submissionId, capabilities: ["form.submit"], maxUses: 1,
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    const publicDraft = { ...programme, submissionId: form.submissionId, token: link.token };
    const lookupUploads = async () => new Map([
      ["confirmed-letter-a", { name: "first.pdf", mimeType: "application/pdf", sizeBytes: 128 }],
      ["confirmed-letter-b", { name: "second.pdf", mimeType: "application/pdf", sizeBytes: 128 }],
    ]);
    const saved = await savePublicNeoFormDraft(db, {
      ...publicDraft, expectedRevision: form.revision, answers: {
        student_details: {
          student_name: "Tomi Ade", guardian_phone: "+2348014699999", student_identifier: "NEO-ACAD-000012", programme: "senior",
        },
        permissions: [{ permission_letter: "confirmed-letter-a" }, { permission_letter: "confirmed-letter-b" }],
      },
    }, lookupUploads);
    const submitted = await submitPublicNeoFormDraft(db, { ...publicDraft, expectedRevision: saved.revision }, lookupUploads);
    const payment = {
      ...programme, submissionId: form.submissionId, providerEventKey: "mock-verified-payment", status: "verified" as const,
      amountMinorUnits: definition.payments.rules[0]!.instalments![0]!.amountMinorUnits,
      currency: definition.payments.currency, now: submitted.submittedAt,
    };
    await recordProgrammePaymentEvent(db, payment);
    assert.equal((await recordProgrammePaymentEvent(db, payment)).duplicate, true);

    const scheduledOutbox = buildNeoScheduledOutboxHandler({
      closeProgramme: closeNeoProgrammeFromScheduledAction,
      handoff: async (tx, { idempotencyKey, ruleKey }) => {
        await tx.execute("INSERT INTO test_neo_handoffs (id, rule_key) VALUES ($1, $2)", [idempotencyKey, ruleKey]);
      },
    });
    const handlers = { scheduledOutbox, inbox: () => undefined, outbox: () => undefined };
    for (let iteration = 0; iteration < 3; iteration++) {
      await Promise.all([db, worker].map((connection) => runDurableWorkerOnce(connection, handlers, { now: submitted.submittedAt })));
    }
    assert.deepEqual(await db.query("SELECT rule_key FROM test_neo_handoffs ORDER BY rule_key"), [{ rule_key: "notice" }]);
    const outcomes = await db.query<{ rule_key: string; outcome: string | null; time_zone: string }>(
      `SELECT action.rule_key, command.response_json::jsonb ->> 'outcome' AS outcome, action.time_zone
       FROM neo_scheduled_actions action JOIN outbox_commands command ON command.id = action.outbox_id
       WHERE action.workspace_id = $1 AND action.rule_key IN ('instalment_reminder', 'missing_permission') ORDER BY action.rule_key, action.due_at`,
      [workspace.id],
    );
    assert.deepEqual(outcomes.map(({ rule_key, outcome }) => [rule_key, outcome]), [
      ["instalment_reminder", "payment_reconciliation_required"], ["instalment_reminder", null], ["instalment_reminder", null],
      ["missing_permission", "condition_false"],
    ]);
    assert.ok(outcomes.every(({ time_zone }) => time_zone === "America/New_York"));

    await transitionProgrammeSubmissionStatus(db, {
      ...manager, submissionId: form.submissionId, to: "under_review", now: submitted.submittedAt,
    });
    const noDelivery = await runDurableWorkerOnce(worker, {
      ...handlers, scheduledOutbox: buildNeoScheduledOutboxHandler({ closeProgramme: closeNeoProgrammeFromScheduledAction }),
    }, { now: submitted.submittedAt });
    assert.deepEqual(noDelivery.outbox?.response, { outcome: "delivery_unavailable" });
    assert.deepEqual(await db.query("SELECT rule_key FROM test_neo_handoffs ORDER BY rule_key"), [{ rule_key: "notice" }]);

    await recordProgrammePaymentEvent(db, {
      ...payment, providerEventKey: "mock-final-payment",
      amountMinorUnits: definition.payments.rules[0]!.amountMinorUnits - payment.amountMinorUnits,
    });
    await runDurableWorkerOnce(worker, handlers, { now: submitted.submittedAt });
    assert.deepEqual(await db.query("SELECT rule_key FROM test_neo_handoffs ORDER BY rule_key"), [{ rule_key: "notice" }, { rule_key: "paid" }]);

    const cutoffDraft = await createProgrammeSubmission(db, { ...programme, kind: "application", now: submitted.submittedAt });
    await assert.rejects(transitionProgrammeSubmissionStatus(db, {
      ...manager, submissionId: cutoffDraft.id, to: "submitted", now: exactDeadline,
    }), { code: "instance_closed" });

    const justBeforeDeadline = new Date(Date.parse(exactDeadline) - 1).toISOString();
    const submitterPid = (await db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid;
    let deniedAdmission: Promise<void> | undefined;
    t.mock.timers.enable({ apis: ["Date"], now: new Date(justBeforeDeadline) });
    try {
      await worker.transaction(async (holding) => {
        await holding.queryOne("SELECT id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
          [workspace.id, instance.id]);
        deniedAdmission = assert.rejects(transitionProgrammeSubmissionStatus(db, {
          ...manager, submissionId: cutoffDraft.id, to: "submitted",
        }), { code: "instance_closed" });
        void deniedAdmission.catch(() => undefined);
        const waitUntil = performance.now() + 8_000;
        while (true) {
          await holding.query("SELECT pg_stat_clear_snapshot()");
          const waiting = await holding.queryOne(
            "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'", [submitterPid],
          );
          if (waiting) break;
          assert.ok(performance.now() < waitUntil, "The admission reached the held programme lock.");
          await delay(10);
        }
        t.mock.timers.setTime(Date.parse(exactDeadline));
      });
      await deniedAdmission;
    } finally {
      t.mock.timers.reset();
    }
    assert.deepEqual(await db.queryOne("SELECT status FROM neo_programme_submissions WHERE id = $1", [cutoffDraft.id]), { status: "draft" });
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM neo_scheduled_actions WHERE submission_id = $1", [cutoffDraft.id]), { count: 0 });

    const beforeClose = await runDurableWorkerOnce(worker, handlers, { now: justBeforeDeadline });
    assert.equal(beforeClose.outbox, undefined);
    const close = await runDurableWorkerOnce(worker, handlers, { now: exactDeadline });
    assert.deepEqual(close.outbox?.response, { outcome: "registration_closed" });
    assert.equal((await getProgrammeInstance(db, programme)).status, "closed");
    const scheduled = await db.query<{ status: string; due_at: string }>(
      `SELECT command.status, action.due_at FROM neo_scheduled_actions action
       JOIN outbox_commands command ON command.id = action.outbox_id WHERE action.workspace_id = $1 AND action.rule_key = 'deadline'
       ORDER BY action.due_at`,
      [workspace.id],
    );
    assert.deepEqual(scheduled, [
      { status: "completed", due_at: exactDeadline },
      { status: "cancelled", due_at: "2030-11-03T05:30:00.000Z" },
      { status: "cancelled", due_at: "2030-11-03T06:30:00.000Z" },
    ]);
    assert.deepEqual(await db.queryOne(
      `SELECT COUNT(*) AS count FROM neo_scheduled_actions action JOIN outbox_commands command ON command.id = action.outbox_id
       WHERE action.workspace_id = $1 AND action.rule_key = 'instalment_reminder' AND command.status = 'cancelled'`, [workspace.id],
    ), { count: 2 });

    const unbound = await enqueueOutboxCommand(db, {
      tenantId: workspace.id, domain: "neo_core", commandContractVersion: "neo-scheduled-action-v1",
      commandType: NEO_SCHEDULED_COMMAND, aggregateType: "neo_scheduled_action", aggregateId: "unbound",
      actionId: "unbound", payload: { scheduledActionId: "unbound" }, idempotencyKey: "neo-scheduled:unbound",
      orderingSequence: 0, provider: "internal", now: exactDeadline,
    });
    const denied = await runDurableWorkerOnce(worker, handlers, { now: exactDeadline });
    assert.equal(denied.outbox?.id, unbound.command.id);
    assert.equal(denied.outbox?.status, "dead_letter");
    assert.deepEqual(await db.queryOne("SELECT COUNT(*) AS count FROM test_neo_handoffs"), { count: 2 });
  } finally {
    await worker?.close();
    await db.close();
  }
});

test("capacity is checked again at dispatch and the worker role closes registration after a later fill", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348014600004", name: "Membership Lead", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Member Office", environment: "test" });
    const manager = { workspaceId: workspace.id, actorUserId: owner.id };
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.capacity.maxRecords = 1;
    definition.scheduledActions = [
      { key: "capacity", trigger: { type: "on_capacity_reached" }, action: { type: "close_registration" } },
      { key: "reminder", trigger: { type: "after_submission", offsetDays: 1 }, action: { type: "notify", capability: "notifications" } },
    ];
    const now = new Date().toISOString();
    const draft = await createNeoApplicationDraft(db, { ...manager, key: "members", name: "Members", definition, now });
    const ref = { ...manager, definitionId: draft.id };
    const preview = await previewNeoApplicationDefinition(db, ref);
    await publishNeoApplicationDefinition(db, { ...ref, expectedDigest: preview.digestSha256, now });
    const instance = await createProgrammeInstance(db, { ...ref, key: "members", name: "Members", now });
    const programme = { ...manager, instanceId: instance.id };
    await transitionProgrammeInstanceStatus(db, { ...programme, to: "open", now });
    const submit = async () => {
      const application = await createProgrammeSubmission(db, { ...programme, kind: "application", now });
      return await transitionProgrammeSubmissionStatus(db, { ...manager, submissionId: application.id, to: "submitted", now });
    };
    const first = await submit();
    await transitionProgrammeSubmissionStatus(db, { ...manager, submissionId: first.id, to: "withdrawn", now });
    assert.deepEqual(await db.queryOne(
      `SELECT command.status, audit.metadata_json::jsonb ->> 'reason' AS reason
       FROM neo_scheduled_actions action JOIN outbox_commands command ON command.id = action.outbox_id
       JOIN neo_workspace_audit_events audit ON audit.subject_id = action.id AND audit.action = 'neo.schedule.cancelled'
       WHERE action.submission_id = $1 AND action.rule_key = 'reminder'`, [first.id],
    ), { status: "cancelled", reason: "submission_ended" });

    const handlers = {
      inbox: () => undefined, outbox: () => undefined,
      scheduledOutbox: buildNeoScheduledOutboxHandler({ closeProgramme: closeNeoProgrammeFromScheduledAction }),
    };
    const missed = await runDurableWorkerOnce(db, handlers, { now });
    assert.deepEqual(missed.outbox?.response, { outcome: "condition_false" });
    assert.equal((await getProgrammeInstance(db, programme)).status, "open");

    await submit();
    const env = {
      APP_ENV: "test", APP_URL: "http://localhost", MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true,
      MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
      RUN_LIVE_INTEGRATION_TESTS: false,
    } as const;
    const web = createAppServer({ db, env: { ...env, PROCESS_ROLE: "web" } });
    web.listen(0, "127.0.0.1");
    await once(web, "listening");
    try {
      await delay(350);
      assert.equal((await getProgrammeInstance(db, programme)).status, "open");
    } finally {
      await new Promise<void>((resolve, reject) => web.close((error) => error ? reject(error) : resolve()));
    }
    const worker = createAppServer({ db, env: { ...env, PROCESS_ROLE: "worker" } });
    worker.listen(0, "127.0.0.1");
    await once(worker, "listening");
    try {
      const waitUntil = performance.now() + 8_000;
      while ((await getProgrammeInstance(db, programme)).status === "open") {
        assert.ok(performance.now() < waitUntil, "The worker role processes the capacity closure.");
        await delay(25);
      }
    } finally {
      await new Promise<void>((resolve, reject) => worker.close((error) => error ? reject(error) : resolve()));
    }
    assert.equal((await getProgrammeInstance(db, programme)).status, "closed");

    const pausedDefinition = structuredClone(definition);
    pausedDefinition.capacity.maxRecords = 2;
    const pausedDraft = await createNeoApplicationDraft(db, { ...manager, key: "paused", name: "Paused registration", definition: pausedDefinition, now });
    const pausedRef = { ...manager, definitionId: pausedDraft.id };
    const pausedPreview = await previewNeoApplicationDefinition(db, pausedRef);
    await publishNeoApplicationDefinition(db, { ...pausedRef, expectedDigest: pausedPreview.digestSha256, now });
    const pausedInstance = await createProgrammeInstance(db, { ...pausedRef, key: "pause-check", name: "Pause check", now });
    const pausedProgramme = { ...manager, instanceId: pausedInstance.id };
    await transitionProgrammeInstanceStatus(db, { ...pausedProgramme, to: "open", now });
    const pausedApplication = await createProgrammeSubmission(db, { ...pausedProgramme, kind: "application", now });
    await transitionProgrammeSubmissionStatus(db, { ...manager, submissionId: pausedApplication.id, to: "submitted", now });
    await transitionProgrammeInstanceStatus(db, { ...pausedProgramme, to: "paused", now });
    const reduction = await proposeProgrammeCapacityChange(db, { ...pausedProgramme, proposedMaxApplications: 1, now });
    await decideProgrammeCapacityChange(db, { ...pausedProgramme, changeId: reduction.id, decision: "approved", now });
    assert.deepEqual((await runDurableWorkerOnce(db, handlers, { now })).outbox?.response, { outcome: "registration_closed" });

    const archivedInstance = await createProgrammeInstance(db, { ...ref, key: "archive-check", name: "Archive check", now });
    const archivedProgramme = { ...manager, instanceId: archivedInstance.id };
    await transitionProgrammeInstanceStatus(db, { ...archivedProgramme, to: "open", now });
    const pending = await createProgrammeSubmission(db, { ...archivedProgramme, kind: "application", now });
    await transitionProgrammeSubmissionStatus(db, { ...manager, submissionId: pending.id, to: "submitted", now });
    await archiveNeoWorkspace(db, { ...manager, now });
    const skipped = await runDurableWorkerOnce(db, handlers, { now });
    assert.deepEqual(skipped.outbox?.response, { outcome: "workspace_inactive" });
    assert.equal((await db.queryOne<{ status: string }>(
      "SELECT status FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2",
      [workspace.id, archivedInstance.id],
    ))?.status, "open");
  } finally {
    await db.close();
  }
});
