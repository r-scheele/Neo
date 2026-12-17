import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createUser } from "../src/commerce/commerce";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import {
  createProgrammeInstance, createProgrammeSubmission, getProgrammeSubmission,
  transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus,
} from "../src/neo-core/programme-runtime";
import { enqueueTenantScopedOutboxCommand, resolveNeoCoreTenantContext } from "../src/neo-core/tenant-isolation";
import { sweepNeoWorkflowDeadlines } from "../src/neo-core/workflow-engine";
import { listNeoWorkspaceAuditEvents, verifyNeoWorkspaceAuditChain } from "../src/neo-core/workspace-audit";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { auditLogsForEntity } from "../src/shared/audit";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { claimNextOutboxCommand, replayOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";

const NOW = "2026-12-15T10:00:00.000Z";
const LATER = "2026-12-15T10:01:01.000Z";

async function ownerWorkspace(db: AppDatabase) {
  const user = await createUser(db, { phoneNumber: "+12025550167", name: "Synthetic owner", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name: "Test academy", environment: "test", now: NOW });
  return { actorUserId: user.id, workspaceId: workspace.id };
}

function isolatedDatabase() {
  const url = testPostgresDatabaseUrl();
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  return {
    db: openDatabase(url, { schema, dropSchemaOnClose: true }),
    connect: () => openDatabase(url, { schema, dropSchemaOnClose: false }),
  };
}

test("approval deadline recovery rolls back a failed audit write and replays once without exposing applicant answers", async () => {
  const { db, connect } = isolatedDatabase();
  try {
    await runMigrations(db);
    const manager = await ownerWorkspace(db);
    const definition = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
    definition.roles.push({ key: "reviewer", name: "Reviewer", permissions: ["submission.read", "submission.review", "submission.approve"] });
    definition.workflow.approvals = [{
      recordKey: "student",
      steps: [{
        key: "owner_check", label: "Owner check", reviewers: [{ roleKey: "owner" }], requiredApprovals: 1,
        deadline: { minutes: 1, escalationRoleKey: "reviewer" },
      }],
    }];
    const draft = await createNeoApplicationDraft(db, { ...manager, key: "academy", name: "Academy", definition, now: NOW });
    const preview = await previewNeoApplicationDefinition(db, { ...manager, definitionId: draft.id });
    const published = await publishNeoApplicationDefinition(db, { ...manager, definitionId: draft.id, expectedDigest: preview.digestSha256, now: NOW });
    const instance = await createProgrammeInstance(db, { ...manager, definitionId: draft.id, versionId: published.version.id, key: "academy", name: "Admissions", now: NOW });
    await transitionProgrammeInstanceStatus(db, { ...manager, instanceId: instance.id, to: "open", now: NOW });

    const privateAnswer = "Synthetic applicant marker 167";
    const draftSubmission = await createProgrammeSubmission(db, {
      ...manager, instanceId: instance.id, kind: "application", answers: { student_name: privateAnswer }, now: NOW,
    });
    await transitionProgrammeSubmissionStatus(db, { ...manager, submissionId: draftSubmission.id, to: "submitted", now: NOW });
    const subject = { ...manager, submissionId: draftSubmission.id };
    assert.equal((await getProgrammeSubmission(db, subject)).answers.student_name, privateAnswer);
    const workspaceAudit = (await listNeoWorkspaceAuditEvents(db, manager)).filter((event) => event.subjectId === draftSubmission.id);
    const legacyAudit = await auditLogsForEntity(db, "neo_programme_submission", draftSubmission.id);
    assert.equal(workspaceAudit.length, 2);
    assert.equal(legacyAudit.length, 2);
    assert.equal(JSON.stringify([workspaceAudit, legacyAudit]).includes(privateAnswer), false);

    const chainBefore = await verifyNeoWorkspaceAuditChain(db, manager);
    assert.equal(chainBefore.valid, true);
    const taskState = () => db.query("SELECT id, role_key, revision, due_at FROM neo_workflow_tasks");
    const taskBefore = await taskState();
    assert.equal(taskBefore.length, 1);
    const escalations = () => db.query<{ id: string; task_id: string }>("SELECT id, task_id FROM neo_workflow_history WHERE event = 'escalate'");
    await db.execute(`
      CREATE FUNCTION reject_escalation_audit() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'neo.workflow.escalate' THEN
          RAISE EXCEPTION 'Synthetic escalation audit failure';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER reject_escalation_audit BEFORE INSERT ON neo_workspace_audit_events
        FOR EACH ROW EXECUTE FUNCTION reject_escalation_audit();
    `);
    const firstWorker = connect();
    try {
      await assert.rejects(sweepNeoWorkflowDeadlines(firstWorker, { now: new Date(LATER) }), /Synthetic escalation audit failure/);
    } finally {
      await firstWorker.close();
    }
    assert.deepEqual(await taskState(), taskBefore);
    assert.deepEqual(await escalations(), []);
    assert.deepEqual(await verifyNeoWorkspaceAuditChain(db, manager), chainBefore);

    await db.execute("DROP TRIGGER reject_escalation_audit ON neo_workspace_audit_events");
    const restarted = connect();
    try {
      assert.equal(await sweepNeoWorkflowDeadlines(restarted, { now: new Date(LATER) }), 1);
      assert.equal(await sweepNeoWorkflowDeadlines(restarted, { now: new Date(LATER) }), 0);
    } finally {
      await restarted.close();
    }
    assert.deepEqual(await taskState(), [{ ...taskBefore[0], role_key: "reviewer", revision: 2, due_at: null }]);
    const history = await escalations();
    assert.equal(history.length, 1);
    const audit = (await listNeoWorkspaceAuditEvents(db, manager)).filter((event) => event.action === "neo.workflow.escalate");
    assert.deepEqual(audit.map(({ subjectId, correlationId, actorType }) => [subjectId, correlationId, actorType]), [
      [history[0]!.task_id, history[0]!.id, "system"],
    ]);
    assert.equal(JSON.stringify(audit).includes(privateAnswer), false);
    assert.deepEqual(await verifyNeoWorkspaceAuditChain(db, manager), {
      valid: true, count: chainBefore.count + 1, lastDigest: audit[0]!.digestSha256,
    });
  } finally {
    await db.close();
  }
});

test("tenant outbox lease recovery keeps one mock delivery and redacts the correlated telemetry", async () => {
  const { db, connect } = isolatedDatabase();
  try {
    await runMigrations(db);
    const manager = await ownerWorkspace(db);
    const context = await resolveNeoCoreTenantContext(db, { ...manager, permission: "programme.manage" });
    const privateBody = "Synthetic private message marker 167";
    const privateResponse = "Synthetic private provider response 167";
    const traceId = "synthetic-operator-recovery-167";
    const input = {
      commandType: "whatsapp_send", aggregateType: "programme_submission", aggregateId: randomUUID(),
      payload: { workspaceId: manager.workspaceId, body: privateBody },
      idempotencyKey: "synthetic-delivery-167", orderingSequence: 0, provider: "mock", traceId, now: NOW,
    };
    const { command } = await enqueueTenantScopedOutboxCommand(db, context, input);

    const providerAttempts: string[] = [];
    const mockDeliveries = new Map<string, string>();
    function sendToMock(attempt: { idempotencyKey: string }) {
      providerAttempts.push(attempt.idempotencyKey);
      if (!mockDeliveries.has(attempt.idempotencyKey)) mockDeliveries.set(attempt.idempotencyKey, privateResponse);
      return { response: mockDeliveries.get(attempt.idempotencyKey) };
    }

    const firstWorker = connect();
    try {
      const claimed = await claimNextOutboxCommand(firstWorker, "original-worker", { now: NOW, leaseMs: 1_000 });
      assert.equal(claimed?.id, command.id);
      assert.deepEqual(claimed?.payload, input.payload);
      sendToMock(claimed!);
      // Leave the committed lease in place to model a worker lost before acknowledging the delivery.
    } finally {
      await firstWorker.close();
    }

    const restarted = connect();
    try {
      const handlers = { inbox: () => undefined, outbox: sendToMock };
      assert.equal((await runDurableWorkerOnce(restarted, handlers, { workerId: "replacement-worker", now: NOW })).outbox, undefined);
      assert.deepEqual(providerAttempts, [command.idempotencyKey]);
      const replay = await enqueueTenantScopedOutboxCommand(restarted, context, { ...input, traceId: "ignored-duplicate-trace" });
      assert.equal(replay.duplicate, true);
      assert.equal(replay.command.id, command.id);
      const recovered = await runDurableWorkerOnce(restarted, handlers, { workerId: "replacement-worker", now: LATER });
      assert.equal(recovered.outbox?.id, command.id);
      assert.equal(recovered.outbox?.status, "completed");
      assert.equal(recovered.outbox?.attempts, 2);
      assert.equal(recovered.outbox?.response, privateResponse);
      await assert.rejects(
        replayOutboxCommand(restarted, command.id, { actorType: "admin", actorId: "synthetic-operator" }, LATER),
        /Only dead-letter or reconciling outbox commands/,
      );
      assert.equal((await runDurableWorkerOnce(restarted, handlers, { workerId: "replacement-worker", now: LATER })).outbox, undefined);
    } finally {
      await restarted.close();
    }

    assert.deepEqual(providerAttempts, [command.idempotencyKey, command.idempotencyKey]);
    assert.equal(mockDeliveries.size, 1);
    const events = await db.query<{ code: string; tenant_id: string; trace_id: string; metadata_json: string }>(
      "SELECT * FROM platform_lifecycle_events WHERE source_id = $1", [command.id],
    );
    assert.deepEqual(events.map((event) => event.code).sort(), [
      "queue.attempted", "queue.claimed", "queue.claimed", "queue.completed", "queue.queued",
    ]);
    for (const event of events) {
      assert.equal(event.tenant_id, manager.workspaceId);
      assert.equal(event.trace_id, traceId);
      assert.deepEqual(Object.keys(JSON.parse(event.metadata_json)).sort(), [
        "attempts", "commandType", "maxAttempts", "queueKind", "reconciliationStatus", "status",
      ]);
    }
    const telemetry = JSON.stringify(events);
    for (const value of [privateBody, privateResponse, command.idempotencyKey]) {
      assert.equal(telemetry.includes(value), false);
    }
  } finally {
    await db.close();
  }
});
