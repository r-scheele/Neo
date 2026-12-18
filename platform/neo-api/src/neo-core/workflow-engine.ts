import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import {
  claimDomainConfirmation, completeDomainConfirmation, createDomainConfirmation, defineDomainConfirmationRegistration,
  DOMAIN_CONFIRMATION_REGISTRATION_VERSION, domainConfirmationToken, getDomainConfirmation,
} from "../shared/platform/domain-confirmation";
import type { NeoApprovalPolicy, NeoApprovalStep } from "./application-definition";
import { loadNeoApplicationDefinitionVersion } from "./application-lifecycle";
import { transitionProgrammeSubmissionStatus, type NeoProgrammeSubmissionStatus } from "./programme-runtime";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";
import { NeoWorkflowError, openApprovalStep, type NeoWorkflowRun, type NeoWorkflowRunStatus, type NeoWorkflowTask } from "./workflow-store";

type Decision = "approve" | "reject" | "request_changes";
type Action = { decision: Decision; reason?: string; revision: number };
type Reviewer = { userId: string; sessionId: string };
type TaskRef = { workspaceId: string; taskId: string };
type TaskContext = NeoWorkflowTask & {
  instance_id: string; definition_id: string; version_id: string; submission_id: string;
  current_step: number; run_status: NeoWorkflowRunStatus; record_key: string;
  submission_status: NeoProgrammeSubmissionStatus; instance_status: string;
  step_keys: string[];
};

export type WorkflowDecisionResult = { runStatus: NeoWorkflowRunStatus; submissionStatus: NeoProgrammeSubmissionStatus };
type StepUpDelivery = (input: { userId: string; phoneNumber: string; secret: string; expiresAt: string }) => Promise<void>;

const confirmationRegistration = defineDomainConfirmationRegistration<"neo-workflow", "decide", Action>({
  schemaVersion: DOMAIN_CONFIRMATION_REGISTRATION_VERSION,
  domain: "neo-workflow",
  actionContractVersion: "neo-workflow-decision-v1",
  codecs: {
    decide: {
      payloadSchemaVersion: "neo-workflow-decision-payload-v1",
      validate(payload) {
        if (!Number.isSafeInteger(payload.revision) || payload.revision < 1) {
          throw new NeoWorkflowError("invalid_input", "Approval revision is invalid.");
        }
        validateDecision(payload.decision, payload.reason);
      },
    },
  },
});

const taskQuery = `SELECT t.*, r.instance_id, r.version_id, r.submission_id, r.step_keys, r.current_step, r.status AS run_status,
  i.definition_id, i.status AS instance_status, s.record_key, s.status AS submission_status
  FROM neo_workflow_tasks t
  JOIN neo_workflow_runs r ON r.workspace_id = t.workspace_id AND r.id = t.run_id
  JOIN neo_programme_instances i ON i.workspace_id = r.workspace_id AND i.id = r.instance_id
  JOIN neo_programme_submissions s ON s.workspace_id = r.workspace_id AND s.instance_id = r.instance_id AND s.id = r.submission_id`;

const hasOtherNamedSlot = `EXISTS (SELECT 1 FROM neo_workflow_tasks assigned
  WHERE assigned.workspace_id = t.workspace_id AND assigned.run_id = t.run_id AND assigned.step = t.step
    AND assigned.state = 'pending' AND assigned.assigned_user_id = $4 AND assigned.id <> t.id)`;

export function createNeoWorkflowEngine(db: AppDatabase, options: { clock?: () => Date; sendStepUp?: StepUpDelivery } = {}) {
  const now = () => (options.clock?.() ?? new Date()).toISOString();

  return {
    async previewDecision(actor: Reviewer, input: TaskRef & { decision: Decision; reason?: string }) {
      strictKeys(input, ["workspaceId", "taskId", "decision", "reason"]);
      const decision = validateDecision(input.decision, input.reason);
      const workspaceId = text(input.workspaceId, "Workspace id");
      const taskId = text(input.taskId, "Task id");
      const userId = text(actor.userId, "Reviewer id");
      const sessionId = scopedSession(actor, taskId);
      const initial = await requireTask(db, workspaceId, taskId);
      await authorizeReviewer(db, userId, initial);
      const preview = await db.transaction(async (tx) => {
        const task = await lockTask(tx, initial);
        await lockMembership(tx, task.workspace_id, [userId]);
        await authorizeReviewer(tx, userId, task);
        const at = now();
        requirePending(task, at);
        await requireAvailableVote(tx, task, userId);
        const { step } = await loadPolicy(tx, task);
        const expiresAt = new Date(Math.min(Date.parse(at) + 5 * 60_000, task.due_at ? Date.parse(task.due_at) : Infinity)).toISOString();
        const payload = { ...decision, revision: task.revision };
        let delivery: Parameters<StepUpDelivery>[0] | undefined;
        if (step.requireStepUp) {
          if (!options.sendStepUp) throw new NeoWorkflowError("step_up_required", "A trusted step-up channel must be available.");
          const user = await tx.queryOne<{ phone_number: string }>("SELECT phone_number FROM users WHERE id = $1", [userId]);
          if (!user) throw new NeoWorkflowError("forbidden", "Reviewer identity is unavailable.");
          delivery = { userId, phoneNumber: user.phone_number, secret: randomBytes(32).toString("base64url"), expiresAt };
        }
        const { confirmation, token } = await createDomainConfirmation(tx, confirmationRegistration, {
          tenantId: task.workspace_id, actionType: "decide", actorId: userId, subjectType: "neo_workflow_task",
          subjectId: task.id, sessionId, payload, expiresAt, idempotencyKey: randomUUID(), now: at,
          displayedSummary: `${step.label}: ${payload.decision}`,
        });
        if (delivery) {
          await tx.execute(
            "INSERT INTO neo_workflow_step_up (confirmation_id, secret_hash) VALUES ($1, $2)",
            [confirmation.id, hash(delivery.secret)],
          );
        }
        return { id: confirmation.id, token, expiresAt, stepUpRequired: Boolean(delivery), delivery };
      });
      const { delivery, ...card } = preview;
      if (delivery) await options.sendStepUp!(delivery);
      return card;
    },

    async confirmDecision(actor: Reviewer, input: TaskRef & { confirmationId: string; token: string; stepUpSecret?: string }): Promise<WorkflowDecisionResult> {
      strictKeys(input, ["workspaceId", "taskId", "confirmationId", "token", "stepUpSecret"]);
      const workspaceId = text(input.workspaceId, "Workspace id");
      const taskId = text(input.taskId, "Task id");
      const confirmationId = text(input.confirmationId, "Confirmation id");
      const token = text(input.token, "Confirmation token");
      const userId = text(actor.userId, "Reviewer id");
      const sessionId = scopedSession(actor, taskId);
      const initial = await requireTask(db, workspaceId, taskId);
      await authorizeReviewer(db, userId, initial);
      return await db.transaction(async (tx) => {
        const task = await lockTask(tx, initial);
        await lockMembership(tx, task.workspace_id, [userId]);
        const roleKey = await authorizeReviewer(tx, userId, task);
        const confirmation = await getDomainConfirmation(tx, confirmationRegistration, { tenantId: task.workspace_id, id: confirmationId });
        if (confirmation.actorId !== userId || confirmation.subjectId !== task.id || confirmation.sessionId !== sessionId
          || !equalSecret(token, domainConfirmationToken(confirmation))) {
          throw new NeoWorkflowError("forbidden", "Confirmation does not match the authenticated review.");
        }
        if (confirmation.status === "completed") return confirmation.result as WorkflowDecisionResult;
        const at = now();
        requirePending(task, at);
        if (confirmation.payload.revision !== task.revision) throw new NeoWorkflowError("conflict", "Approval task changed. Open a fresh preview.");
        await requireAvailableVote(tx, task, userId);
        const { policy, step } = await loadPolicy(tx, task);
        if (step.requireStepUp) {
          const proof = await tx.queryOne<{ secret_hash: string }>(
            "SELECT secret_hash FROM neo_workflow_step_up WHERE confirmation_id = $1", [confirmation.id],
          );
          if (!proof || typeof input.stepUpSecret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(input.stepUpSecret)
            || !equalSecret(proof.secret_hash, hash(input.stepUpSecret))) {
            throw new NeoWorkflowError("step_up_required", "Valid step-up verification is required.");
          }
        }
        const claimed = await claimDomainConfirmation(tx, confirmationRegistration, {
          tenantId: task.workspace_id, token, actorId: userId, subjectId: task.id,
          sessionId, confirmationEventId: randomUUID(), now: at,
        });
        const result = await applyDecision(tx, { task, policy, step, action: claimed.payload, userId, roleKey, confirmationId: claimed.id, now: at });
        await tx.execute("DELETE FROM neo_workflow_step_up WHERE confirmation_id = $1", [claimed.id]);
        await completeDomainConfirmation(tx, confirmationRegistration, { tenantId: task.workspace_id, id: claimed.id, result, now: at });
        return result;
      });
    },

    async listReviewQueue(actor: Pick<Reviewer, "userId">, input: {
      workspaceId: string; instanceId: string; limit?: number; offset?: number; stageKind?: "submitted" | "under_review";
    }) {
      strictKeys(input, ["workspaceId", "instanceId", "limit", "offset", "stageKind"]);
      const workspaceId = text(input.workspaceId, "Workspace id");
      const instanceId = text(input.instanceId, "Instance id");
      const userId = text(actor.userId, "Reviewer id");
      const limit = boundedInteger(input.limit, 25, 1, 100);
      const offset = boundedInteger(input.offset, 0, 0, 10_000);
      if (input.stageKind !== undefined && input.stageKind !== "submitted" && input.stageKind !== "under_review") {
        throw new NeoWorkflowError("invalid_input", "Unsupported review queue stage.");
      }
      return await withMembershipSnapshot(db, workspaceId, userId, async (tx) => {
        const context = await instanceAccess(tx, workspaceId, instanceId, userId, "submission.review");
        if (!context.authorization.permissions.includes("submission.approve")) {
          throw new NeoWorkflowError("forbidden", "Review queue requires approval permission.");
        }
        const tasks = await tx.query<TaskContext>(
          `${taskQuery} WHERE t.workspace_id = $1 AND r.instance_id = $2 AND t.role_key = $3
           AND (t.assigned_user_id = $4 OR (t.assigned_user_id IS NULL AND NOT ${hasOtherNamedSlot}))
           AND t.state = 'pending' AND r.status = 'pending' AND i.status <> 'archived'
           AND (t.due_at IS NULL OR t.due_at > $5)
           AND ($8::text IS NULL OR s.status = $8)
           AND NOT EXISTS (SELECT 1 FROM neo_workflow_history h WHERE h.workspace_id = t.workspace_id
             AND h.run_id = t.run_id AND h.step = t.step AND h.actor_user_id = $4 AND h.confirmation_id IS NOT NULL)
           ORDER BY t.updated_at DESC, t.id LIMIT $6 OFFSET $7`,
          [workspaceId, instanceId, context.authorization.roleKey, userId, now(), limit, offset, input.stageKind ?? null],
        );
        return tasks.map((task) => ({ ...taskSummary(task), recordKey: task.record_key }));
      });
    },

    async getApprovalCard(actor: Reviewer, input: TaskRef) {
      strictKeys(input, ["workspaceId", "taskId"]);
      const workspaceId = text(input.workspaceId, "Workspace id");
      const taskId = text(input.taskId, "Task id");
      const userId = text(actor.userId, "Reviewer id");
      return await withMembershipSnapshot(db, workspaceId, userId, async (tx) => {
        const task = await requireTask(tx, workspaceId, taskId);
        await authorizeReviewer(tx, userId, task);
        const { step } = await loadPolicy(tx, task);
        const run = await tx.queryOne<Pick<NeoWorkflowRun, "answers_json">>(
          "SELECT answers_json FROM neo_workflow_runs WHERE workspace_id = $1 AND id = $2", [workspaceId, task.run_id],
        );
        if (!run) throw new NeoWorkflowError("not_found", "Approval run not found.");
        return {
          ...taskSummary(task), title: step.label, answers: JSON.parse(run.answers_json) as Record<string, unknown>,
          stepUpRequired: Boolean(step.requireStepUp), requiredApprovals: step.requiredApprovals, runStatus: task.run_status,
        };
      });
    },

    async listApprovalHistory(actor: Reviewer, input: { workspaceId: string; instanceId: string; submissionId: string; limit?: number; offset?: number }) {
      strictKeys(input, ["workspaceId", "instanceId", "submissionId", "limit", "offset"]);
      const workspaceId = text(input.workspaceId, "Workspace id");
      const instanceId = text(input.instanceId, "Instance id");
      const submissionId = text(input.submissionId, "Submission id");
      const userId = text(actor.userId, "Reviewer id");
      return await withMembershipSnapshot(db, workspaceId, userId, async (tx) => {
        await instanceAccess(tx, workspaceId, instanceId, userId, "submission.read");
        return await tx.query<{
          id: string; attempt: number; step: number; event: string; actor_user_id: string | null; actor_role_key: string | null;
          target_user_id: string | null; target_role_key: string | null; reason: string | null; resulting_status: NeoWorkflowRunStatus; created_at: string;
        }>(
          `SELECT h.id, r.attempt, h.step, h.event, h.actor_user_id, h.actor_role_key,
                  h.target_user_id, h.target_role_key, h.reason, h.resulting_status, h.created_at
           FROM neo_workflow_history h JOIN neo_workflow_runs r ON r.workspace_id = h.workspace_id AND r.id = h.run_id
           WHERE h.workspace_id = $1 AND r.instance_id = $2 AND r.submission_id = $3 ORDER BY r.attempt DESC, h.event_number DESC
           LIMIT $4 OFFSET $5`,
          [workspaceId, instanceId, submissionId, boundedInteger(input.limit, 25, 1, 100), boundedInteger(input.offset, 0, 0, 10_000)],
        );
      });
    },

    async listOutcomeNotifications(actor: Reviewer, input: { workspaceId: string; instanceId: string; limit?: number }) {
      strictKeys(input, ["workspaceId", "instanceId", "limit"]);
      const workspaceId = text(input.workspaceId, "Workspace id");
      const instanceId = text(input.instanceId, "Instance id");
      const userId = text(actor.userId, "Account id");
      return await withMembershipSnapshot(db, workspaceId, userId, async (tx) => {
        await instanceAccess(tx, workspaceId, instanceId, userId, "submission.read");
        return await tx.query<{ id: string; submission_id: string; status: string; ended_at: string }>(
          `SELECT r.id, r.submission_id, r.status, r.ended_at
           FROM neo_workflow_runs r JOIN neo_programme_submissions s
             ON s.workspace_id = r.workspace_id AND s.instance_id = r.instance_id AND s.id = r.submission_id
           WHERE r.workspace_id = $1 AND r.instance_id = $2 AND s.created_by_user_id = $3
             AND r.status IN ('approved', 'rejected', 'changes_requested')
           ORDER BY r.ended_at DESC, r.id LIMIT $4`, [workspaceId, instanceId, userId, boundedInteger(input.limit, 25, 1, 100)],
        );
      });
    },

    async delegateTask(actor: Reviewer, input: TaskRef & { userId: string }) {
      strictKeys(input, ["workspaceId", "taskId", "userId"]);
      const initial = await requireTask(db, text(input.workspaceId, "Workspace id"), text(input.taskId, "Task id"));
      const userId = text(actor.userId, "Reviewer id");
      const targetId = text(input.userId, "Delegate id");
      if (targetId === userId) throw new NeoWorkflowError("invalid_input", "Choose a different reviewer.");
      await authorizeReviewer(db, userId, initial);
      return await db.transaction(async (tx) => {
        const task = await lockTask(tx, initial);
        await lockMembership(tx, task.workspace_id, [userId, targetId]);
        const roleKey = await authorizeReviewer(tx, userId, task);
        const at = now();
        requirePending(task, at);
        const { step } = await loadPolicy(tx, task);
        if (!step.allowDelegation || task.assigned_user_id !== userId) {
          throw new NeoWorkflowError("forbidden", "The assigned reviewer cannot delegate this task.");
        }
        await authorizeReviewer(tx, targetId, { ...task, assigned_user_id: targetId });
        await requireAvailableVote(tx, task, targetId);
        await tx.execute(
          "UPDATE neo_workflow_tasks SET assigned_user_id = $1, revision = revision + 1, updated_at = $2 WHERE workspace_id = $3 AND id = $4",
          [targetId, at, task.workspace_id, task.id],
        );
        await addHistory(tx, { task, event: "delegate", userId, roleKey, targetId, targetRole: roleKey, status: "pending", now: at });
        return { taskId: task.id, revision: task.revision + 1 };
      });
    },
  };
}

export async function sweepNeoWorkflowDeadlines(db: AppDatabase, options: { now?: Date; limit?: number } = {}): Promise<number> {
  const now = (options.now ?? new Date()).toISOString();
  await db.execute(
    `DELETE FROM neo_workflow_step_up WHERE confirmation_id IN (
      SELECT s.confirmation_id FROM neo_workflow_step_up s
      JOIN platform_pending_confirmations c ON c.id = s.confirmation_id
      WHERE c.expires_at <= $1 OR c.status NOT IN ('awaiting_confirmation', 'executing')
      ORDER BY c.expires_at, c.id LIMIT 100
    )`, [now],
  );
  const candidates = await db.query<TaskContext>(
    `${taskQuery} JOIN neo_workspaces w ON w.id = t.workspace_id
     WHERE t.state = 'pending' AND t.due_at <= $1 AND r.status = 'pending'
       AND i.status <> 'archived' AND w.status = 'active'
     ORDER BY t.due_at, t.id LIMIT $2`, [now, boundedInteger(options.limit, 16, 1, 100)],
  );
  let escalated = 0;
  for (const candidate of candidates) {
    escalated += await db.transaction(async (tx) => {
      if (!await lockSubject(tx, candidate, true)) return 0;
      const task = await requireTask(tx, candidate.workspace_id, candidate.id);
      if (task.state !== "pending" || task.run_status !== "pending" || task.step !== task.current_step
        || task.instance_status === "archived" || !task.due_at || task.due_at > now) return 0;
      const workspace = await tx.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE", [task.workspace_id]);
      if (!workspace) return 0;
      const { step } = await loadPolicy(tx, task);
      const targetRole = step.deadline?.escalationRoleKey;
      if (!targetRole) throw new NeoWorkflowError("integrity_error", "Approval deadline has no escalation role.");
      await tx.execute(
        `UPDATE neo_workflow_tasks SET role_key = $1, assigned_user_id = NULL, revision = revision + 1, due_at = NULL, updated_at = $2
         WHERE workspace_id = $3 AND id = $4`, [targetRole, now, task.workspace_id, task.id],
      );
      await addHistory(tx, { task, event: "escalate", targetRole, status: "pending", now });
      return 1;
    });
  }
  return escalated;
}

async function instanceAccess(
  db: AppDatabase, workspaceId: string, instanceId: string, userId: string, permission: "submission.read" | "submission.review",
) {
  const instance = await db.queryOne<{ definition_id: string }>(
    "SELECT definition_id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2", [workspaceId, instanceId],
  );
  if (!instance) throw new NeoWorkflowError("not_found", "Programme instance not found.");
  return await resolveNeoCoreTenantContext(db, {
    actorUserId: userId, workspaceId, permission, scope: { type: "application", ref: instance.definition_id },
  });
}

function taskSummary(task: TaskContext) {
  return {
    taskId: task.id, runId: task.run_id, instanceId: task.instance_id, submissionId: task.submission_id, step: task.step_keys[task.step - 1],
    revision: task.revision, state: task.state, dueAt: task.due_at, updatedAt: task.updated_at,
  };
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new NeoWorkflowError("invalid_input", `Expected an integer between ${min} and ${max}.`);
  }
  return value;
}

async function applyDecision(db: AppDatabase, input: {
  task: TaskContext; policy: NeoApprovalPolicy; step: NeoApprovalStep; action: Action;
  userId: string; roleKey: string; confirmationId: string; now: string;
}): Promise<WorkflowDecisionResult> {
  const { task, step, action, now } = input;
  const count = await db.queryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM neo_workflow_history WHERE workspace_id = $1 AND run_id = $2 AND step = $3 AND event = 'approve'",
    [task.workspace_id, task.run_id, task.step],
  );
  const stepPassed = action.decision === "approve" && (count?.count ?? 0) + 1 >= step.requiredApprovals;
  const nextKey = stepPassed ? task.step_keys[task.step] : undefined;
  const status = action.decision === "reject" ? "rejected"
    : action.decision === "request_changes" ? "changes_requested"
    : stepPassed && !nextKey ? "approved" : "pending";
  await db.execute(
    "UPDATE neo_workflow_tasks SET state = 'decided', updated_at = $1 WHERE workspace_id = $2 AND id = $3",
    [now, task.workspace_id, task.id],
  );
  if (status !== "pending" || nextKey) {
    await db.execute(
      "UPDATE neo_workflow_tasks SET state = 'cancelled', updated_at = $1 WHERE workspace_id = $2 AND run_id = $3 AND state = 'pending'",
      [now, task.workspace_id, task.run_id],
    );
  }
  if (nextKey) {
    const next = input.policy.steps.find((candidate) => candidate.key === nextKey);
    if (!next) throw new NeoWorkflowError("integrity_error", "Next approval step is unavailable.");
    await db.execute("UPDATE neo_workflow_runs SET current_step = $1 WHERE workspace_id = $2 AND id = $3", [task.step + 1, task.workspace_id, task.run_id]);
    await openApprovalStep(db, { workspaceId: task.workspace_id, runId: task.run_id, step: next, index: task.step + 1, now });
  }
  let submissionStatus = task.submission_status;
  if (status !== "pending") {
    await db.execute("UPDATE neo_workflow_runs SET status = $1, ended_at = $2 WHERE workspace_id = $3 AND id = $4", [status, now, task.workspace_id, task.run_id]);
    const submission = await transitionProgrammeSubmissionStatus(db, {
      actorUserId: input.userId, workspaceId: task.workspace_id, submissionId: task.submission_id, to: status, now,
    });
    submissionStatus = submission.status;
  }
  await addHistory(db, {
    task, event: action.decision, userId: input.userId, roleKey: input.roleKey,
    reason: action.reason, confirmationId: input.confirmationId, status, now,
  });
  return { runStatus: status, submissionStatus };
}

async function addHistory(db: AppDatabase, input: {
  task: TaskContext; event: Decision | "delegate" | "escalate"; userId?: string; roleKey?: string;
  targetId?: string; targetRole?: string; reason?: string; confirmationId?: string; status: NeoWorkflowRunStatus; now: string;
}): Promise<void> {
  const { task } = input;
  const id = randomUUID();
  await db.execute(
    `INSERT INTO neo_workflow_history (
      id, workspace_id, run_id, task_id, step, event, actor_user_id, actor_role_key, target_user_id, target_role_key,
      reason, confirmation_id, resulting_status, created_at, event_number
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
      (SELECT COALESCE(MAX(event_number), 0) + 1 FROM neo_workflow_history WHERE workspace_id = $2 AND run_id = $3)
    )`,
    [id, task.workspace_id, task.run_id, task.id, task.step, input.event, input.userId ?? null, input.roleKey ?? null,
      input.targetId ?? null, input.targetRole ?? null, input.reason ?? null, input.confirmationId ?? null, input.status, input.now],
  );
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId: task.workspace_id, actor: input.userId ? { type: "user", userId: input.userId } : { type: "system" },
    action: `neo.workflow.${input.event}`, subjectType: "neo_workflow_task", subjectId: task.id, correlationId: id,
    metadata: { runId: task.run_id, step: task.step, ...(input.roleKey ? { role: input.roleKey } : {}), result: input.status },
    now: input.now,
  });
}

async function requireTask(db: AppDatabase, workspaceId: string, taskId: string): Promise<TaskContext> {
  const task = await db.queryOne<TaskContext>(`${taskQuery} WHERE t.workspace_id = $1 AND t.id = $2`, [workspaceId, taskId]);
  if (!task) throw new NeoWorkflowError("not_found", "Approval task not found.");
  return task;
}

async function lockSubject(db: AppDatabase, task: TaskContext, skipLocked = false): Promise<boolean> {
  const lock = skipLocked ? "FOR UPDATE SKIP LOCKED" : "FOR UPDATE";
  const instance = await db.queryOne(`SELECT id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 ${lock}`, [task.workspace_id, task.instance_id]);
  if (!instance) return false;
  return Boolean(await db.queryOne(
    `SELECT id FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 ${lock}`,
    [task.workspace_id, task.instance_id, task.submission_id],
  ));
}

async function lockTask(db: AppDatabase, task: TaskContext): Promise<TaskContext> {
  if (!await lockSubject(db, task)) throw new NeoWorkflowError("not_found", "Approval submission not found.");
  return await requireTask(db, task.workspace_id, task.id);
}

async function lockMembership(db: AppDatabase, workspaceId: string, userIds: string[]): Promise<void> {
  // Match membership writes: lock members before their roles and workspace.
  const members = await db.query<{ user_id: string; role_id: string }>(
    `SELECT user_id, role_id FROM neo_workspace_members
     WHERE workspace_id = $1 AND user_id = ANY($2::text[]) ORDER BY user_id FOR SHARE`, [workspaceId, userIds],
  );
  if (members.length) {
    await db.query(
      "SELECT id FROM neo_workspace_roles WHERE workspace_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR SHARE",
      [workspaceId, members.map(({ role_id }) => role_id)],
    );
  }
  const workspace = await db.queryOne<{ owner_user_id: string }>(
    "SELECT owner_user_id FROM neo_workspaces WHERE id = $1 FOR SHARE", [workspaceId],
  );
  if (!workspace) throw new NeoWorkflowError("not_found", "Workspace not found.");
  const lockedUsers = new Set(members.map(({ user_id }) => user_id));
  if (userIds.some((userId) => userId !== workspace.owner_user_id && !lockedUsers.has(userId))) {
    throw new NeoWorkflowError("forbidden", "Workspace membership is required.");
  }
}

async function withMembershipSnapshot<T>(
  db: AppDatabase, workspaceId: string, userId: string, read: (transaction: AppDatabase) => Promise<T>,
): Promise<T> {
  return await db.transaction(async (tx) => {
    // Membership writes take the member row before replacing its scopes.
    await lockMembership(tx, workspaceId, [userId]);
    return await read(tx);
  });
}

async function authorizeReviewer(db: AppDatabase, userId: string, task: TaskContext): Promise<string> {
  const { authorization } = await resolveNeoCoreTenantContext(db, {
    actorUserId: userId, workspaceId: task.workspace_id, permission: "submission.review",
    scope: { type: "application", ref: task.definition_id },
  });
  if (!authorization.permissions.includes("submission.approve") || authorization.roleKey !== task.role_key
    || (task.assigned_user_id && task.assigned_user_id !== userId)) {
    throw new NeoWorkflowError("forbidden", "Approval task is assigned to another reviewer.");
  }
  return authorization.roleKey;
}

async function requireAvailableVote(db: AppDatabase, task: TaskContext, userId: string): Promise<void> {
  const vote = await db.queryOne(
    `SELECT id FROM neo_workflow_history WHERE workspace_id = $1 AND run_id = $2 AND step = $3
     AND actor_user_id = $4 AND confirmation_id IS NOT NULL`, [task.workspace_id, task.run_id, task.step, userId],
  );
  if (vote) throw new NeoWorkflowError("conflict", "This reviewer already decided a slot on the step.");
  if (task.assigned_user_id === userId) return;
  const assigned = await db.queryOne(
    `SELECT id FROM neo_workflow_tasks t WHERE t.workspace_id = $1 AND t.run_id = $2 AND t.id = $3 AND ${hasOtherNamedSlot}`,
    [task.workspace_id, task.run_id, task.id, userId],
  );
  if (assigned) throw new NeoWorkflowError("conflict", "This reviewer must use their assigned slot on the step.");
}

function requirePending(task: TaskContext, at: string): void {
  if (task.state !== "pending" || task.run_status !== "pending" || task.step !== task.current_step
    || task.instance_status === "archived" || !["submitted", "under_review"].includes(task.submission_status)) {
    throw new NeoWorkflowError("conflict", "Approval task is no longer pending.");
  }
  if (task.due_at && task.due_at <= at) throw new NeoWorkflowError("expired", "Approval deadline passed.");
}

async function loadPolicy(db: AppDatabase, task: TaskContext): Promise<{ policy: NeoApprovalPolicy; step: NeoApprovalStep }> {
  const { compiled } = await loadNeoApplicationDefinitionVersion(db, { workspaceId: task.workspace_id, versionId: task.version_id });
  const policy = compiled.definition.workflow.approvals?.find((candidate) => candidate.recordKey === task.record_key);
  const step = policy?.steps.find((candidate) => candidate.key === task.step_keys[task.step - 1]);
  if (!policy || !step) throw new NeoWorkflowError("integrity_error", "Approval step is unavailable.");
  return { policy, step };
}

function validateDecision(decision: unknown, reason: unknown): { decision: Decision; reason?: string } {
  if (decision !== "approve" && decision !== "reject" && decision !== "request_changes") {
    throw new NeoWorkflowError("invalid_input", "Unknown approval decision.");
  }
  if (reason === undefined && decision === "approve") return { decision };
  return { decision, reason: text(reason, "Decision reason", 1000) };
}

function scopedSession(actor: Reviewer, taskId: string): string {
  return hash(JSON.stringify([text(actor.userId, "Reviewer id"), text(actor.sessionId, "Session id"), taskId]));
}

function text(value: unknown, name: string, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new NeoWorkflowError("invalid_input", `${name} is invalid.`);
  }
  return value.trim();
}

function strictKeys(value: object, keys: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new NeoWorkflowError("invalid_input", "Unexpected approval fields.");
  }
}

function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }

function equalSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
