import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import type { NeoApplicationDefinition, NeoApprovalPolicy, NeoApprovalStep } from "./application-definition";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";
import { meterNeoSandboxOperation, NeoBillingEntitlementError } from "./workspace-billing";

export type NeoWorkflowRunStatus = "pending" | "approved" | "rejected" | "changes_requested" | "withdrawn" | "cancelled";
export type NeoWorkflowRun = {
  id: string;
  workspace_id: string;
  instance_id: string;
  submission_id: string;
  version_id: string;
  attempt: number;
  answers_json: string;
  step_keys: string[];
  current_step: number;
  status: NeoWorkflowRunStatus;
  started_at: string;
  ended_at: string | null;
};

export type NeoWorkflowTask = {
  id: string;
  workspace_id: string;
  run_id: string;
  step: number;
  slot: number;
  role_key: string;
  assigned_user_id: string | null;
  state: "pending" | "decided" | "cancelled";
  revision: number;
  due_at: string | null;
  created_at: string;
  updated_at: string;
};

export class NeoWorkflowError extends Error {
  constructor(public readonly code: "invalid_input" | "forbidden" | "not_found" | "conflict" | "expired" | "step_up_required" | "integrity_error", message: string) {
    super(message);
    this.name = "NeoWorkflowError";
  }
}

export async function loadLatestApprovalRun(db: AppDatabase, workspaceId: string, submissionId: string): Promise<NeoWorkflowRun | undefined> {
  return (await db.queryOne<NeoWorkflowRun>(
    "SELECT * FROM neo_workflow_runs WHERE workspace_id = $1 AND submission_id = $2 ORDER BY attempt DESC LIMIT 1",
    [workspaceId, submissionId],
  )) ?? undefined;
}

export async function startApprovalRun(db: AppDatabase, input: {
  workspaceId: string;
  instanceId: string;
  submissionId: string;
  versionId: string;
  definition: NeoApplicationDefinition;
  policy: NeoApprovalPolicy;
  answers: Record<string, unknown>;
  now: string;
}): Promise<void> {
  const record = input.definition.records.find((record) => record.key === input.policy.recordKey);
  if (!record) throw new NeoWorkflowError("integrity_error", "Approval record type is unavailable.");
  const steps = input.policy.steps.filter(({ when }) => {
    if (!when) return true;
    const field = record.fields.find((field) => field.key === when.field);
    const value = Object.hasOwn(input.answers, when.field) ? input.answers[when.field] : undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < (field?.min ?? -Infinity) || value > (field?.max ?? Infinity)) {
      throw new NeoWorkflowError("invalid_input", `Supply a valid number for ${when.field} before submitting.`);
    }
    return when.op === "gte" ? value >= when.value : value < when.value;
  });
  const previous = await loadLatestApprovalRun(db, input.workspaceId, input.submissionId);
  if (previous && previous.status !== "changes_requested") {
    throw new NeoWorkflowError("conflict", "The previous approval run is not awaiting corrections.");
  }
  const attempt = (previous?.attempt ?? 0) + 1;
  const entitlement = await meterNeoSandboxOperation(db, {
    workspaceId: input.workspaceId, source: "approval_workflow",
    operationId: `${input.submissionId}-${attempt}`, metric: "automation_runs", delta: 1,
  }, () => new Date(input.now));
  if (entitlement?.allowed === false) throw new NeoBillingEntitlementError(entitlement.reason);
  const runId = randomUUID();
  await db.execute(
    `INSERT INTO neo_workflow_runs (
      id, workspace_id, instance_id, submission_id, version_id, attempt, answers_json, step_keys, status, started_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)`,
    [runId, input.workspaceId, input.instanceId, input.submissionId, input.versionId,
      attempt, JSON.stringify(input.answers), steps.map((step) => step.key), input.now],
  );
  await openApprovalStep(db, { workspaceId: input.workspaceId, runId, step: steps[0]!, index: 1, now: input.now });
}

export async function openApprovalStep(db: AppDatabase, input: {
  workspaceId: string;
  runId: string;
  step: NeoApprovalStep;
  index: number;
  now: string;
}): Promise<void> {
  const dueAt = input.step.deadline ? new Date(Date.parse(input.now) + input.step.deadline.minutes * 60_000).toISOString() : null;
  for (const [index, reviewer] of input.step.reviewers.entries()) {
    await db.execute(
      `INSERT INTO neo_workflow_tasks (
        id, workspace_id, run_id, step, slot, role_key, assigned_user_id, state, due_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $9)`,
      [randomUUID(), input.workspaceId, input.runId, input.index, index + 1, reviewer.roleKey, reviewer.userId ?? null, dueAt, input.now],
    );
  }
}

export async function validateApprovalAssignments(
  db: AppDatabase, input: { workspaceId: string; definitionId: string; policies: readonly NeoApprovalPolicy[] },
): Promise<void> {
  const roles = new Set<string>();
  const named = new Map<string, Set<string>>();
  for (const policy of input.policies) {
    for (const step of policy.steps) {
      if (step.deadline) roles.add(step.deadline.escalationRoleKey);
      for (const reviewer of step.reviewers) {
        roles.add(reviewer.roleKey);
        if (!reviewer.userId) continue;
        const expected = named.get(reviewer.userId) ?? new Set();
        expected.add(reviewer.roleKey);
        named.set(reviewer.userId, expected);
      }
    }
  }
  for (const roleKey of roles) await requireApprovalRole(db, input.workspaceId, roleKey);
  for (const [userId, expected] of named) {
    const { authorization } = await resolveNeoCoreTenantContext(db, {
      actorUserId: userId, workspaceId: input.workspaceId, permission: "submission.review",
      scope: { type: "application", ref: input.definitionId },
    });
    if (expected.size !== 1 || !expected.has(authorization.roleKey) || !authorization.permissions.includes("submission.approve")) {
      throw new NeoWorkflowError("forbidden", "Named reviewer must hold the configured approval role and permissions in this application.");
    }
  }
}

async function requireApprovalRole(db: AppDatabase, workspaceId: string, roleKey: string): Promise<void> {
  const role = await db.queryOne<{ permissions_json: string }>(
    "SELECT permissions_json FROM neo_workspace_roles WHERE workspace_id = $1 AND key = $2",
    [workspaceId, roleKey],
  );
  const permissions = role ? JSON.parse(role.permissions_json) as string[] : [];
  if (!permissions.includes("submission.review") || !permissions.includes("submission.approve")) {
    throw new NeoWorkflowError("invalid_input", "Approval roles must exist in the workspace and hold review and approval permissions.");
  }
}

export async function cancelPendingApprovalRuns(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; submissionId?: string; now: string;
}): Promise<void> {
  await db.execute(
    `UPDATE neo_workflow_tasks SET state = 'cancelled', updated_at = $1
      WHERE workspace_id = $2 AND state = 'pending' AND run_id IN (
        SELECT id FROM neo_workflow_runs WHERE workspace_id = $2 AND instance_id = $3
          AND ($4::text IS NULL OR submission_id = $4) AND status = 'pending'
      )`,
    [input.now, input.workspaceId, input.instanceId, input.submissionId ?? null],
  );
  await db.execute(
    `UPDATE neo_workflow_runs SET status = $1, ended_at = $2
      WHERE workspace_id = $3 AND instance_id = $4 AND ($5::text IS NULL OR submission_id = $5) AND status = 'pending'`,
    [input.submissionId ? "withdrawn" : "cancelled", input.now, input.workspaceId, input.instanceId, input.submissionId ?? null],
  );
}
