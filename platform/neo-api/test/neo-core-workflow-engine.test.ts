import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createUser } from "../src/commerce/commerce";
import { compileNeoApplicationDefinition, type NeoApprovalStep } from "../src/neo-core/application-definition";
import { NEO_TRAINING_ACADEMY_EXAMPLE } from "../src/neo-core/application-examples";
import { createNeoApplicationDraft, previewNeoApplicationDefinition, publishNeoApplicationDefinition } from "../src/neo-core/application-lifecycle";
import { acceptNeoWorkspaceInvitation, changeNeoWorkspaceMemberRole, createNeoWorkspaceInvitation, suspendNeoWorkspaceMember } from "../src/neo-core/membership";
import {
  createProgrammeInstance, createProgrammeSubmission, getProgrammeSubmission, recordProgrammePaymentEvent,
  transitionProgrammeInstanceStatus, transitionProgrammeSubmissionStatus, updateProgrammeSubmissionDraft,
} from "../src/neo-core/programme-runtime";
import { createNeoWorkflowEngine, sweepNeoWorkflowDeadlines } from "../src/neo-core/workflow-engine";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";

const time = "2026-12-15T10:00:00.000Z";
const later = "2026-12-15T10:01:01.000Z";

function ownerStep(step: Partial<NeoApprovalStep> = {}): NeoApprovalStep {
  return { key: "owner_check", label: "Owner check", reviewers: [{ roleKey: "owner" }], requiredApprovals: 1, ...step };
}

function definition(steps: NeoApprovalStep[]) {
  const value = structuredClone(NEO_TRAINING_ACADEMY_EXAMPLE);
  value.records[0]!.fields.push({ key: "amount", label: "Requested amount", type: "number", required: true, min: 0, max: 1_000_000 });
  value.roles.push({ key: "reviewer", name: "Reviewer", permissions: ["submission.read", "submission.review", "submission.approve"] });
  value.workflow.approvals = [{ recordKey: "student", steps }];
  return value;
}

async function fixture(db: AppDatabase) {
  await runMigrations(db);
  const owner = await createUser(db, { phoneNumber: "+2348014300000", name: "Academy Owner", roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Workflow Academy", environment: "test", now: time });
  const workspaceId = workspace.id;
  const actor = { userId: owner.id, sessionId: "owner-session" };
  const manager = { workspaceId, actorUserId: owner.id };

  async function programme(steps: NeoApprovalStep[], key = "academy") {
    const draft = await createNeoApplicationDraft(db, { ...manager, key, name: "Academy", definition: definition(steps), now: time });
    const preview = await previewNeoApplicationDefinition(db, { ...manager, definitionId: draft.id });
    const published = await publishNeoApplicationDefinition(db, { ...manager, definitionId: draft.id, expectedDigest: preview.digestSha256, now: time });
    const instance = await createProgrammeInstance(db, { ...manager, definitionId: draft.id, versionId: published.version.id, key, name: "Academy admissions", now: time });
    await transitionProgrammeInstanceStatus(db, { ...manager, instanceId: instance.id, to: "open", now: time });
    return { instanceId: instance.id, definitionId: draft.id };
  }

  async function reviewer(index: number, definitionId?: string) {
    const phoneNumber = `+234801430000${index}`;
    const user = await createUser(db, { phoneNumber, name: `Reviewer ${index}`, roles: ["buyer"] });
    const { token } = await createNeoWorkspaceInvitation(db, {
      ...manager, invitedPhoneNumber: phoneNumber, roleKey: "reviewer",
      ...(definitionId ? { scopes: [{ type: "application", ref: definitionId }] } : {}),
      expiresAt: "2026-12-16T10:00:00.000Z", now: time,
    });
    const member = await acceptNeoWorkspaceInvitation(db, { actorUserId: user.id, token, now: time });
    return { userId: user.id, sessionId: `reviewer-${index}`, memberId: member.member.id, phoneNumber };
  }

  const draft = (instanceId: string, answers: Record<string, unknown>) => createProgrammeSubmission(db, {
    ...manager, instanceId, kind: "application", answers, now: time,
  });
  const transition = (submissionId: string, to: Parameters<typeof transitionProgrammeSubmissionStatus>[1]["to"]) =>
    transitionProgrammeSubmissionStatus(db, { ...manager, submissionId, to, now: time });
  async function submit(instanceId: string, amount = 0) {
    return await transition((await draft(instanceId, { student_name: "Ada", amount })).id, "submitted");
  }

  return { workspaceId, actor, manager, programme, reviewer, draft, submit, transition };
}

type Engine = ReturnType<typeof createNeoWorkflowEngine>;
async function vote(engine: Engine, actor: { userId: string; sessionId: string }, workspaceId: string, taskId: string,
  decision: "approve" | "reject" | "request_changes", reason?: string) {
  const ref = { workspaceId, taskId };
  const preview = await engine.previewDecision(actor, { ...ref, decision, reason });
  return await engine.confirmDecision(actor, { ...ref, confirmationId: preview.id, token: preview.token });
}

test("compiler keeps old definitions and rejects unsafe, ambiguous or invalid approval policies", () => {
  const original = compileNeoApplicationDefinition(NEO_TRAINING_ACADEMY_EXAMPLE);
  assert.equal(Object.hasOwn(original.definition.workflow, "approvals"), false);
  assert.equal(compileNeoApplicationDefinition(JSON.parse(original.canonicalJson)).digestSha256, original.digestSha256);
  const good = definition([
    ownerStep(),
    ownerStep({ key: "large", when: { field: "amount", op: "gte", value: 500_000 } }),
  ]);
  const compiled = compileNeoApplicationDefinition(good);
  assert.equal(compileNeoApplicationDefinition(JSON.parse(compiled.canonicalJson)).digestSha256, compiled.digestSha256);
  assert.notEqual(compiled.digestSha256, original.digestSha256);

  for (const step of [
    ownerStep({ requiredApprovals: 2 }),
    ownerStep({ reviewers: [{ roleKey: "missing" }] }),
    ownerStep({ reviewers: [{ roleKey: "owner", userId: "same" }, { roleKey: "owner", userId: "same" }] }),
    ownerStep({ deadline: { minutes: 0, escalationRoleKey: "reviewer" } }),
    ownerStep({ when: { field: "student_name", op: "gte", value: 0 } }),
    ownerStep({ when: { field: "amount", op: "gte", value: 0 } }),
    { ...ownerStep(), expression: "amount >= 1" },
  ]) assert.throws(() => compileNeoApplicationDefinition(definition([step])));
});

test("sequential and conditional approval run before a parallel quorum with application scope", async () => {
  const db = openTestDatabase();
  try {
    const f = await fixture(db);
    const programme = await f.programme([
      ownerStep(),
      ownerStep({
        key: "high_amount", label: "High amount review", when: { field: "amount", op: "gte", value: 500_000 },
        reviewers: [{ roleKey: "reviewer" }, { roleKey: "reviewer" }, { roleKey: "reviewer" }], requiredApprovals: 2,
      }),
    ]);
    const other = await f.programme([ownerStep()], "other_academy");
    const a = await f.reviewer(1, programme.definitionId);
    const b = await f.reviewer(2, programme.definitionId);
    const outsider = await f.reviewer(3, other.definitionId);
    const engine = createNeoWorkflowEngine(db, { clock: () => new Date(time) });
    const query = { workspaceId: f.workspaceId, instanceId: programme.instanceId };

    const small = await f.submit(programme.instanceId, 499_999);
    const brief = await engine.listReviewQueue(f.actor, query);
    assert.equal(brief.length, 1);
    assert.equal((await vote(engine, f.actor, f.workspaceId, brief[0]!.taskId, "approve")).submissionStatus, "approved");
    assert.equal((await engine.listOutcomeNotifications(f.actor, query))[0]?.submission_id, small.id);

    const large = await f.submit(programme.instanceId, 500_000);
    for (const status of ["approved", "rejected", "changes_requested"] as const) {
      await assert.rejects(f.transition(large.id, status), { code: "invalid_transition" });
    }
    assert.deepEqual(await engine.listReviewQueue(a, query), []);
    const first = (await engine.listReviewQueue(f.actor, query))[0]!;
    assert.equal((await vote(engine, f.actor, f.workspaceId, first.taskId, "approve")).submissionStatus, "submitted");
    const tasks = await engine.listReviewQueue(a, query);
    assert.equal(tasks.length, 3);
    assert.ok(tasks.every((task) => task.step === "high_amount"));
    const taskId = tasks[0]!.taskId;
    await assert.rejects(engine.getApprovalCard(outsider, { workspaceId: f.workspaceId, taskId }), { code: "forbidden" });
    await assert.rejects(engine.getApprovalCard(a, { workspaceId: "wrong-workspace", taskId }), { code: "not_found" });
    await assert.rejects(engine.previewDecision(a, { workspaceId: f.workspaceId, taskId, decision: "approve", actorUserId: f.actor.userId } as never),
      { code: "invalid_input" });
    assert.equal((await engine.getApprovalCard(a, { workspaceId: f.workspaceId, taskId })).answers.amount, 500_000);
    await vote(engine, a, f.workspaceId, taskId, "approve");
    await assert.rejects(vote(engine, a, f.workspaceId, tasks[1]!.taskId, "approve"), { code: "conflict" });
    assert.equal((await engine.listReviewQueue(a, query)).length, 0);
    assert.equal((await vote(engine, b, f.workspaceId, tasks[1]!.taskId, "approve")).submissionStatus, "approved");
    assert.deepEqual(await engine.listReviewQueue(b, query), []);
    assert.equal((await engine.listApprovalHistory(f.actor, { ...query, submissionId: large.id })).length, 3);
  } finally { await db.close(); }
});

test("corrections preserve immutable decision history and an exact snapshot per attempt", async () => {
  const db = openTestDatabase();
  try {
    const f = await fixture(db);
    const programme = await f.programme([
      ownerStep(), ownerStep({ key: "higher", when: { field: "amount", op: "gte", value: 500_000 } }),
    ]);
    const engine = createNeoWorkflowEngine(db, { clock: () => new Date(time) });
    const query = { workspaceId: f.workspaceId, instanceId: programme.instanceId };
    const pending = await f.draft(programme.instanceId, { student_name: "Ada", amount: "0" });
    await assert.rejects(f.transition(pending.id, "submitted"), { code: "invalid_input" });
    assert.equal((await getProgrammeSubmission(db, { ...f.manager, submissionId: pending.id })).status, "draft");
    await updateProgrammeSubmissionDraft(db, { ...f.manager, submissionId: pending.id, answers: { student_name: "Ada", amount: 0 }, now: time });
    await f.transition(pending.id, "submitted");
    const first = (await engine.listReviewQueue(f.actor, query))[0]!;
    await assert.rejects(vote(engine, f.actor, f.workspaceId, first.taskId, "request_changes"), { code: "invalid_input" });
    assert.equal((await vote(engine, f.actor, f.workspaceId, first.taskId, "request_changes", "Confirm student name")).submissionStatus, "changes_requested");
    await updateProgrammeSubmissionDraft(db, { ...f.manager, submissionId: pending.id, answers: { student_name: "Ada Okafor", amount: 0 }, now: time });
    await f.transition(pending.id, "submitted");
    const second = (await engine.listReviewQueue(f.actor, query))[0]!;
    assert.notEqual(first.runId, second.runId);
    assert.equal((await engine.getApprovalCard(f.actor, { workspaceId: f.workspaceId, taskId: first.taskId })).answers.student_name, "Ada");
    assert.equal((await engine.getApprovalCard(f.actor, { workspaceId: f.workspaceId, taskId: second.taskId })).answers.student_name, "Ada Okafor");
    await recordProgrammePaymentEvent(db, {
      ...f.manager, instanceId: programme.instanceId, submissionId: pending.id, providerEventKey: "test-verified", amountMinorUnits: 100,
      currency: "NGN", status: "verified", occurredAt: time, now: time,
    });
    assert.equal((await vote(engine, f.actor, f.workspaceId, second.taskId, "reject", "Application declined")).submissionStatus, "rejected");
    assert.equal((await getProgrammeSubmission(db, { ...f.manager, submissionId: pending.id })).paymentStatus, "refund_required");
    const history = await engine.listApprovalHistory(f.actor, { ...query, submissionId: pending.id });
    assert.deepEqual(history.map((entry) => [entry.attempt, entry.reason, entry.resulting_status]), [
      [2, "Application declined", "rejected"], [1, "Confirm student name", "changes_requested"],
    ]);
    await assert.rejects(db.execute("UPDATE neo_workflow_history SET reason = 'changed' WHERE id = $1", [history[0]!.id]), /append-only/);
    await assert.rejects(db.execute("DELETE FROM neo_workflow_history WHERE id = $1", [history[0]!.id]), /append-only/);
  } finally { await db.close(); }
});

test("deadline escalation is exactly once after reconnect and invalidates the previous preview", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let second: AppDatabase | undefined;
  try {
    const f = await fixture(db);
    second = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    await second.query("SELECT 1");
    const p = await f.programme([ownerStep({ deadline: { minutes: 1, escalationRoleKey: "reviewer" } })]);
    const reviewer = await f.reviewer(1, p.definitionId);
    const submission = await f.submit(p.instanceId);
    let clock = time;
    const engine = createNeoWorkflowEngine(db, { clock: () => new Date(clock) });
    const query = { workspaceId: f.workspaceId, instanceId: p.instanceId };
    const [task] = await engine.listReviewQueue(f.actor, query);
    const ref = { workspaceId: f.workspaceId, taskId: task!.taskId };
    const old = await engine.previewDecision(f.actor, { ...ref, decision: "approve" });
    clock = later;
    await assert.rejects(engine.confirmDecision(f.actor, { ...ref, confirmationId: old.id, token: old.token }), { code: "expired" });
    const work = await Promise.all([db, second].map((candidate) => sweepNeoWorkflowDeadlines(candidate, { now: new Date(later) })));
    assert.equal(work[0]! + work[1]!, 1);
    assert.equal(await sweepNeoWorkflowDeadlines(second, { now: new Date(later) }), 0);
    const restarted = createNeoWorkflowEngine(second, { clock: () => new Date(later) });
    assert.deepEqual(await restarted.listReviewQueue(f.actor, query), []);
    assert.equal((await restarted.listReviewQueue(reviewer, query))[0]?.revision, 2);
    assert.equal((await vote(restarted, reviewer, f.workspaceId, ref.taskId, "approve")).submissionStatus, "approved");
    const history = await restarted.listApprovalHistory(reviewer, { ...query, submissionId: submission.id });
    assert.equal(history.filter((entry) => entry.event === "escalate").length, 1);
  } finally { await second?.close(); await db.close(); }
});

test("delegation and step-up bind decisions to the current reviewer, session and revision", async () => {
  const db = openTestDatabase();
  try {
    const f = await fixture(db);
    const first = await f.reviewer(1);
    const second = await f.reviewer(2);
    const p = await f.programme([ownerStep({
      reviewers: [{ roleKey: "reviewer", userId: first.userId }], allowDelegation: true, requireStepUp: true,
    })]);
    await f.submit(p.instanceId);
    const secrets: Array<{ userId: string; phoneNumber: string; secret: string }> = [];
    const engine = createNeoWorkflowEngine(db, {
      clock: () => new Date(time), sendStepUp: async (delivery) => { secrets.push(delivery); },
    });
    const query = { workspaceId: f.workspaceId, instanceId: p.instanceId };
    const taskId = (await engine.listReviewQueue(first, query))[0]!.taskId;
    const ref = { workspaceId: f.workspaceId, taskId };
    const old = await engine.previewDecision(first, { ...ref, decision: "approve" });
    assert.equal(Object.hasOwn(old, "secret"), false);
    assert.equal((await engine.delegateTask(first, { ...ref, userId: second.userId })).revision, 2);
    await assert.rejects(engine.confirmDecision(first, { ...ref, confirmationId: old.id, token: old.token, stepUpSecret: secrets[0]!.secret }), { code: "forbidden" });
    await assert.rejects(engine.confirmDecision(second, { ...ref, confirmationId: old.id, token: old.token, stepUpSecret: secrets[0]!.secret }), { code: "forbidden" });

    const fresh = await engine.previewDecision(second, { ...ref, decision: "approve" });
    assert.equal(secrets[1]?.phoneNumber, second.phoneNumber);
    const input = { ...ref, confirmationId: fresh.id, token: fresh.token };
    await assert.rejects(engine.confirmDecision(second, input), { code: "step_up_required" });
    await assert.rejects(engine.confirmDecision({ ...second, sessionId: "not-the-session" }, { ...input, stepUpSecret: secrets[1]!.secret }), { code: "forbidden" });
    await assert.rejects(engine.confirmDecision(second, { ...input, stepUpSecret: secrets[0]!.secret }), { code: "step_up_required" });
    const result = await engine.confirmDecision(second, { ...input, stepUpSecret: secrets[1]!.secret });
    assert.equal(result.submissionStatus, "approved");
    assert.deepEqual(await engine.confirmDecision(second, input), result);
    assert.equal(await db.queryOne("SELECT secret_hash FROM neo_workflow_step_up WHERE confirmation_id = $1", [fresh.id]), undefined);
  } finally { await db.close(); }
});

test("a role or submission change after preview denies the pending decision", async () => {
  const db = openTestDatabase();
  try {
    const f = await fixture(db);
    const p = await f.programme([ownerStep({ reviewers: [{ roleKey: "reviewer" }, { roleKey: "reviewer" }], requiredApprovals: 1 })]);
    const reviewer = await f.reviewer(1, p.definitionId);
    const backup = await f.reviewer(2, p.definitionId);
    const engine = createNeoWorkflowEngine(db, { clock: () => new Date(time) });
    const query = { workspaceId: f.workspaceId, instanceId: p.instanceId };
    const first = await f.submit(p.instanceId);
    const tasks = await engine.listReviewQueue(reviewer, query);
    const ref = { workspaceId: f.workspaceId, taskId: tasks[0]!.taskId };
    const preview = await engine.previewDecision(reviewer, { ...ref, decision: "approve" });
    await suspendNeoWorkspaceMember(db, { ...f.manager, memberId: reviewer.memberId, now: time });
    await assert.rejects(engine.confirmDecision(reviewer, { ...ref, confirmationId: preview.id, token: preview.token }), { code: "forbidden" });
    const backupPreview = await engine.previewDecision(backup, { ...ref, decision: "approve" });
    await f.transition(first.id, "withdrawn");
    await assert.rejects(engine.confirmDecision(backup, { ...ref, confirmationId: backupPreview.id, token: backupPreview.token }), { code: "conflict" });
    assert.equal((await engine.listReviewQueue(backup, query)).length, 0);

    await f.submit(p.instanceId);
    const any = await engine.listReviewQueue(backup, query);
    assert.equal(any.length, 2);
    assert.equal((await vote(engine, backup, f.workspaceId, any[0]!.taskId, "approve")).submissionStatus, "approved");
    assert.equal((await engine.listReviewQueue(backup, query)).length, 0);
  } finally { await db.close(); }
});

test("two independent decisions reach unanimity and an audit failure rolls back the last decision", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let second: AppDatabase | undefined;
  try {
    const f = await fixture(db);
    second = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    await second.query("SELECT 1");
    const p = await f.programme([ownerStep({ reviewers: [{ roleKey: "reviewer" }, { roleKey: "reviewer" }], requiredApprovals: 2 })]);
    const a = await f.reviewer(1, p.definitionId);
    const b = await f.reviewer(2, p.definitionId);
    const pending = await f.submit(p.instanceId);
    const engine = createNeoWorkflowEngine(db, { clock: () => new Date(time) });
    const concurrent = createNeoWorkflowEngine(second, { clock: () => new Date(time) });
    const query = { workspaceId: f.workspaceId, instanceId: p.instanceId };
    const [first, secondTask] = await engine.listReviewQueue(a, query);
    const aRef = { workspaceId: f.workspaceId, taskId: first!.taskId };
    const bRef = { workspaceId: f.workspaceId, taskId: secondTask!.taskId };
    const aPreview = await engine.previewDecision(a, { ...aRef, decision: "approve" });
    const bPreview = await concurrent.previewDecision(b, { ...bRef, decision: "approve" });
    await db.execute(`
      CREATE FUNCTION deny_final_approval_audit() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = 'neo.workflow.approve' AND NEW.metadata_json::jsonb->>'result' = 'approved' THEN
          RAISE EXCEPTION 'Deliberate final audit failure';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER deny_final_approval_audit BEFORE INSERT ON neo_workspace_audit_events
        FOR EACH ROW EXECUTE FUNCTION deny_final_approval_audit();
    `);
    const aInput = { ...aRef, confirmationId: aPreview.id, token: aPreview.token };
    const bInput = { ...bRef, confirmationId: bPreview.id, token: bPreview.token };
    const results = await Promise.allSettled([engine.confirmDecision(a, aInput), concurrent.confirmDecision(b, bInput)]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const failed = results.findIndex((result) => result.status === "rejected");
    const rejection = results[failed] as PromiseRejectedResult;
    assert.match(String(rejection.reason), /Deliberate final audit failure/);
    assert.equal((await getProgrammeSubmission(db, { ...f.manager, submissionId: pending.id })).status, "submitted");
    assert.equal((await engine.listApprovalHistory(f.actor, { ...query, submissionId: pending.id })).length, 1);
    await db.execute("DROP TRIGGER deny_final_approval_audit ON neo_workspace_audit_events");
    const retry = failed === 0 ? engine.confirmDecision(a, aInput) : concurrent.confirmDecision(b, bInput);
    assert.equal((await retry).submissionStatus, "approved");
    assert.deepEqual((await engine.listApprovalHistory(f.actor, { ...query, submissionId: pending.id })).map((entry) => entry.resulting_status),
      ["approved", "pending"]);
  } finally { await second?.close(); await db.close(); }
});

test("a named reviewer cannot strand a quorum by taking an open slot", async () => {
  const db = openTestDatabase();
  try {
    const f = await fixture(db);
    const named = await f.reviewer(1);
    const other = await f.reviewer(2);
    const p = await f.programme([ownerStep({
      reviewers: [{ roleKey: "reviewer", userId: named.userId }, { roleKey: "reviewer" }],
      requiredApprovals: 2, allowDelegation: true,
    })]);
    await f.submit(p.instanceId);
    const engine = createNeoWorkflowEngine(db, { clock: () => new Date(time) });
    const query = { workspaceId: f.workspaceId, instanceId: p.instanceId };
    const [open] = await engine.listReviewQueue(other, query);
    assert.ok(open);
    await assert.rejects(engine.previewDecision(named, {
      workspaceId: f.workspaceId, taskId: open.taskId, decision: "approve",
    }), { code: "conflict" });
    const namedQueue = await engine.listReviewQueue(named, query);
    assert.equal(namedQueue.length, 1);
    const [assigned] = namedQueue;
    assert.notEqual(assigned!.taskId, open.taskId);
    const openRef = { workspaceId: f.workspaceId, taskId: open.taskId };
    const preview = await engine.previewDecision(other, { ...openRef, decision: "approve" });
    await engine.delegateTask(named, { workspaceId: f.workspaceId, taskId: assigned!.taskId, userId: other.userId });
    await assert.rejects(engine.confirmDecision(other, { ...openRef, confirmationId: preview.id, token: preview.token }), { code: "conflict" });
    assert.equal((await vote(engine, other, f.workspaceId, assigned!.taskId, "approve")).runStatus, "pending");
    assert.equal((await vote(engine, named, f.workspaceId, open.taskId, "approve")).runStatus, "approved");
  } finally { await db.close(); }
});

test("approval cards cannot combine an old role with a newly granted scope", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  let writerDb: AppDatabase | undefined;
  let mutation: ReturnType<typeof changeNeoWorkspaceMemberRole> | undefined;
  try {
    const f = await fixture(db);
    writerDb = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    const writerPid = (await writerDb.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid;
    const target = await f.programme([ownerStep({ reviewers: [{ roleKey: "reviewer" }] })], "private-intake");
    const other = await f.programme([ownerStep()], "other-intake");
    const person = await f.reviewer(1, other.definitionId);
    const supervisor = await f.reviewer(2, target.definitionId);
    await f.submit(target.instanceId);
    const leader = createNeoWorkflowEngine(db, { clock: () => new Date(time) });
    const ref = { workspaceId: f.workspaceId, taskId: (await leader.listReviewQueue(supervisor, { workspaceId: f.workspaceId, instanceId: target.instanceId }))[0]!.taskId };
    await assert.rejects(leader.getApprovalCard(person, ref), { code: "forbidden" });
    let hitScopeRead = false;
    let committed = false;
    let lockWait = false;
    const writing = writerDb;
    function interleave(connection: AppDatabase): AppDatabase {
      return new Proxy(connection, {
        get(targetDb, key, receiver) {
          if (key === "transaction") {
            return <T>(action: (transaction: AppDatabase) => Promise<T> | T) =>
              targetDb.transaction((transaction) => action(interleave(transaction)));
          }
          if (key === "queryOne") {
            return async (sql: string, params?: unknown[]) => {
              if (!hitScopeRead && sql.includes("FROM neo_workspace_member_scopes") && params?.[1] === person.userId) {
                hitScopeRead = true;
                mutation = changeNeoWorkspaceMemberRole(writing, {
                  ...f.manager, memberId: person.memberId, roleKey: "coordinator",
                  scopes: [{ type: "application", ref: target.definitionId }],
                });
                void mutation.then(() => { committed = true; }, () => { committed = true; });
                const until = Date.now() + 8_000;
                while (!committed && Date.now() < until) {
                  await targetDb.query("SELECT pg_stat_clear_snapshot()");
                  const waiting = await targetDb.queryOne(
                    "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'", [writerPid],
                  );
                  if (waiting) { lockWait = true; break; }
                  await delay(10);
                }
                assert.ok(committed || lockWait, "The membership writer reached the role/scope change.");
              }
              return await targetDb.queryOne(sql, params);
            };
          }
          const value = Reflect.get(targetDb, key, receiver);
          return typeof value === "function" ? value.bind(targetDb) : value;
        },
      });
    }
    const engine = createNeoWorkflowEngine(interleave(db), { clock: () => new Date(time) });
    await assert.rejects(engine.getApprovalCard(person, ref), { code: "forbidden" });
    assert.ok(hitScopeRead);
    await mutation;
    assert.equal(lockWait, true, "The scope change waits for the authorized read to finish.");
    await assert.rejects(leader.getApprovalCard(person, ref), { code: "forbidden" });
  } finally { await mutation?.catch(() => undefined); await writerDb?.close(); await db.close(); }
});
