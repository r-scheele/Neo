import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import {
  canonicalParticipantPhoneKeyOf, isCanonicalParticipantContext, resolveCanonicalParticipant, withCanonicalParticipantLock,
  type CanonicalParticipantContext,
} from "../shared/identity";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";

export type NeoTaskActor =
  | { kind: "participant"; context: CanonicalParticipantContext }
  | { kind: "workspace"; workspaceId: string; actorUserId: string };

type TaskState =
  | "created" | "running" | "waiting_timer" | "waiting_signal" | "waiting_approval" | "waiting_human"
  | "reconciling" | "paused" | "completed" | "cancelled" | "expired" | "failed" | "compensated";

const waitStates = {
  scheduled: "waiting_timer", deadline: "waiting_timer", profile: "waiting_signal",
  user: "waiting_signal", vendor: "waiting_signal", external: "waiting_signal",
  payment: "waiting_approval", authorisation: "waiting_approval", operator: "waiting_human",
} as const;

type WaitReason = keyof typeof waitStates;
type TaskDefinition = {
  version: 1;
  completion: { kind: "verified_fact" } | { kind: "settled_children"; minSuccessful: number };
};
type TaskDetails = { purpose: string; definition: TaskDefinition; deadlineAt?: string };
type CustomerAction =
  | { operation: "pause" | "resume" }
  | { operation: "cancel"; reason?: "prerequisite_unsatisfied" }
  | { operation: "edit"; details: TaskDetails };
type TaskEvidence = {
  kind: "signal" | "timer" | "human" | "completion" | "effect_unknown" | "effect_resolved" | "failure" | "compensation" | "approval" | "approval_declined" | "approval_timeout" | "wait_timeout";
  id: string;
};
type AdapterAction =
  | { operation: "start" | "expire" }
  | { operation: "wait"; reason: WaitReason; evidence?: TaskEvidence }
  | { operation: "continue" | "reconcile" | "resolve" | "fail" | "compensate"; evidence: TaskEvidence }
  | { operation: "approval_declined"; evidence: TaskEvidence & { kind: "approval_declined" } }
  | { operation: "approval_timeout"; evidence: TaskEvidence & { kind: "approval_timeout" } }
  | { operation: "wait_timeout"; evidence: TaskEvidence & { kind: "wait_timeout" } }
  | { operation: "complete"; evidence?: TaskEvidence };

type Owner = {
  ownerKey: string; actorId: string; actorKind: "participant" | "workspace_member"; participantId?: string; workspaceId?: string;
  originTenantId: string; originDomain: "commerce" | "homes" | "workspace"; originHomesParticipantId?: string;
};
type TaskRow = {
  owner_key: string; participant_id: string | null; tenant_id: string | null; initiated_by_user_id: string;
  origin_tenant_id: string; origin_domain: Owner["originDomain"]; origin_homes_participant_id: string | null; approval_id: string | null; changed_at: string;
  id: string; parent_id: string | null; goal_id: string | null; purpose: string; state: TaskState;
  state_version: number; execution_epoch: number; deadline_at: string | null; wait_reason: WaitReason | null;
  evidence_ref: string | null; min_successful_children: number | null;
};
type TaskEvent = {
  task_id: string; event_key: string; state_version: number; from_state: TaskState | null;
  to_state: TaskState; operation: string; reason_code: string | null; actor_kind: string;
  execution_epoch: number; definition_version: number; evidence_kind: string | null; evidence_ref: string | null; deadline_at: string | null; min_successful_children: number | null; occurred_at: string; recorded_at: string; request_fingerprint: string | null;
};
type TaskEpoch = { id: string; epoch: number };

export class NeoTaskError extends Error {
  constructor(readonly code: "forbidden" | "not_found" | "conflict" | "stale" | "invalid", message: string) {
    super(message);
    this.name = "NeoTaskError";
  }
}

function invalid(message: string): never {
  throw new NeoTaskError("invalid", message);
}

function reference(value: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,200}$/.test(value)) invalid("Invalid task reference.");
  return value;
}

function timestamp(value: string): string {
  if (typeof value !== "string" || !/(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
    invalid("Task times require an explicit time zone.");
  }
  return new Date(value).toISOString();
}

function normaliseDetails(details: TaskDetails, business: boolean) {
  const purpose = typeof details?.purpose === "string" ? details.purpose.trim() : "";
  if (!purpose || purpose.length > 240 || (business && !/^[a-z][a-z0-9_.-]{0,79}$/.test(purpose))) {
    invalid("Invalid task purpose.");
  }
  const definition = details.definition;
  if (definition?.version !== 1) invalid("Unsupported task definition version.");
  const condition = definition.completion;
  if (condition?.kind !== "settled_children" && condition?.kind !== "verified_fact") invalid("Invalid task completion condition.");
  if (condition.kind === "settled_children" && (!Number.isInteger(condition.minSuccessful)
    || condition.minSuccessful < 1 || condition.minSuccessful > 100)) invalid("Invalid child success threshold.");
  return {
    purpose, minSuccessful: condition.kind === "settled_children" ? condition.minSuccessful : null,
    deadlineAt: details.deadlineAt === undefined ? null : timestamp(details.deadlineAt),
  };
}

function fingerprint(value: object): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function withOwner<T>(
  db: AppDatabase, actor: NeoTaskActor, write: boolean, action: (transaction: AppDatabase, owner: Owner) => Promise<T>,
): Promise<T> {
  try {
    if (actor.kind === "participant") {
      if (!isCanonicalParticipantContext(actor.context)) throw new NeoTaskError("forbidden", "Task access denied.");
      return await withCanonicalParticipantLock(db, actor.context.phoneNumber, async (transaction) => {
        const participant = await resolveCanonicalParticipant(transaction, actor.context);
        if (!participant || await isTaskOwnerErased(transaction, participant.userId)) {
          throw new NeoTaskError("forbidden", "Task access denied.");
        }
        return await action(transaction, {
          ownerKey: `participant:${participant.userId}`, actorId: participant.userId, actorKind: "participant", participantId: participant.userId,
          originTenantId: actor.context.tenantId, originDomain: actor.context.domain, originHomesParticipantId: participant.participantId,
        });
      });
    }
    if (actor.kind !== "workspace") throw new NeoTaskError("forbidden", "Task access denied.");
    return await db.transaction(async (transaction) => {
      await transaction.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [actor.workspaceId]);
      const member = await transaction.queryOne(
        "SELECT id FROM neo_workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active' FOR SHARE",
        [actor.workspaceId, actor.actorUserId],
      );
      if (!member) throw new NeoTaskError("forbidden", "Task access denied.");
      const context = await resolveNeoCoreTenantContext(transaction, {
        actorUserId: actor.actorUserId, workspaceId: actor.workspaceId,
        permission: write ? "programme.manage" : "programme.read", scope: { type: "workspace", ref: actor.workspaceId },
      });
      if (!await transaction.queryOne("SELECT id FROM users WHERE id = $1 AND identity_state = 'active' FOR SHARE", [context.actorUserId])
        || await isTaskOwnerErased(transaction, context.actorUserId)) throw new NeoTaskError("forbidden", "Task access denied.");
      return await action(transaction, {
        ownerKey: `workspace:${context.workspaceId}`, actorId: context.actorUserId, actorKind: "workspace_member",
        workspaceId: context.workspaceId, originTenantId: context.workspaceId, originDomain: "workspace",
      });
    });
  } catch (error) {
    return mapTaskError(error);
  }
}

function mapTaskError(error: unknown): never {
  const code = (error as { code?: string }).code;
  if (code === "23514" || code === "23503") {
    const detail = (error as Error).message;
    console.warn("Neo task constraint refused", { code, detail });
    const expected = ["Task nesting may contain at most 20 levels", "Settle timely task completion before retrying expiry",
      "Settle timely task wake signal before retrying expiry"];
    throw new NeoTaskError("invalid", expected.includes(detail) ? detail : "Task operation is not allowed.");
  }
  throw error;
}

async function isTaskOwnerErased(db: AppDatabase, participantId: string): Promise<boolean> {
  return Boolean(await db.queryOne("SELECT participant_id FROM neo_task_erased_participants WHERE participant_id = $1", [participantId]));
}

async function loadTask(db: AppDatabase, owner: Owner, taskId: string): Promise<TaskRow> {
  const row = await db.queryOne<TaskRow>(
    `WITH RECURSIVE ancestry AS (
       SELECT * FROM neo_tasks WHERE id = $2 AND owner_key = $1
       UNION ALL SELECT parent.* FROM neo_tasks parent JOIN ancestry child ON child.parent_id = parent.id
     )
     SELECT * FROM ancestry WHERE id = $2 AND NOT EXISTS (
       SELECT 1 FROM ancestry JOIN homes_participants origin ON origin.id = ancestry.origin_homes_participant_id
       WHERE origin.erased_at IS NOT NULL
     )`,
    [owner.ownerKey, reference(taskId)],
  );
  if (!row) throw new NeoTaskError("not_found", "Task not found.");
  return row;
}

async function lockTaskGraph(db: AppDatabase, owner: Owner, taskId: string, cascade: boolean, skipLocked = false): Promise<TaskRow> {
  const root = await db.queryOne<{ id: string }>(
    `WITH RECURSIVE ancestors AS (
       SELECT id, parent_id FROM neo_tasks WHERE id = $1 AND owner_key = $2
       UNION ALL SELECT parent.id, parent.parent_id FROM neo_tasks parent JOIN ancestors child ON parent.id = child.parent_id
     )
     SELECT root.id FROM neo_tasks root JOIN ancestors ON root.id = ancestors.id
     WHERE root.parent_id IS NULL FOR UPDATE OF root${skipLocked ? " SKIP LOCKED" : ""}`,
    [reference(taskId), owner.ownerKey],
  );
  const task = await loadTask(db, owner, taskId);
  if (!root) throw new NeoTaskError(skipLocked ? "conflict" : "not_found", "Task graph is unavailable.");
  if (cascade) {
    await db.query(
      `WITH RECURSIVE descendants AS (
         SELECT id FROM neo_tasks WHERE parent_id = $1
         UNION ALL SELECT child.id FROM neo_tasks child JOIN descendants parent ON child.parent_id = parent.id
       )
       SELECT id FROM neo_tasks WHERE id = $1 OR id IN (SELECT id FROM descendants) ORDER BY id FOR UPDATE`,
      [task.id],
    );
  } else if (root.id !== task.id) {
    await db.queryOne("SELECT id FROM neo_tasks WHERE id = $1 FOR UPDATE", [task.id]);
  }
  return task;
}

function receipt(event: TaskEvent) {
  return { id: event.task_id, state: event.to_state, version: event.state_version, epoch: event.execution_epoch };
}

function replay(event: TaskEvent, digest: string) {
  if (event.request_fingerprint !== digest) throw new NeoTaskError("conflict", "Task key is already used for a different request.");
  return receipt(event);
}

async function ancestorEpochs(db: AppDatabase, task: TaskRow): Promise<TaskEpoch[]> {
  return (await db.queryOne<{ epochs: TaskEpoch[] }>(
    "SELECT neo_task_ancestor_epochs($1) AS epochs", [task.parent_id],
  ))!.epochs;
}

export function createNeoTask(db: AppDatabase, actor: NeoTaskActor, input: TaskDetails & {
  requestId: string; parentId?: string; goalId?: string; prerequisites?: readonly string[];
}, now = new Date().toISOString()) {
  const eventKey = `request:${reference(input.requestId)}`;
  const details = normaliseDetails(input, actor.kind === "workspace");
  const parent = input.parentId === undefined ? null : reference(input.parentId);
  const goal = input.goalId === undefined ? null : reference(input.goalId);
  const prerequisites = [...new Set((input.prerequisites ?? []).map(reference))].sort();
  if (prerequisites.length > 100 || (prerequisites.length && !parent)) invalid("Task prerequisites must be siblings.");
  const digest = fingerprint({ ...details, parent, goal, prerequisites });
  return withOwner(db, actor, true, async (transaction, owner) => {
    if (parent) await lockTaskGraph(transaction, owner, parent, false);
    // Serialize only replays of this create key. Workspace row locks remain shared.
    return await transaction.withAdvisoryLock(JSON.stringify(["neo-task-create", owner.ownerKey, eventKey]), async () => {
      const prior = await transaction.queryOne<TaskEvent>(
        "SELECT * FROM neo_task_events WHERE owner_key = $1 AND operation = 'create' AND event_key = $2",
        [owner.ownerKey, eventKey],
      );
      if (prior) {
        await loadTask(transaction, owner, prior.task_id);
        return replay(prior, digest);
      }
      const id = randomUUID();
      await transaction.execute(
        `INSERT INTO neo_tasks (id, participant_id, tenant_id, parent_id, goal_id, purpose, min_successful_children,
          deadline_at, state, state_version, changed_at, event_occurred_at, operation, actor_kind, actor_id, event_key,
          request_fingerprint, origin_tenant_id, origin_domain, origin_homes_participant_id, initiated_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'created', 1, $9, $9, 'create', $10, $11, $12, $13, $14, $15, $16, $11)`,
        [id, owner.participantId ?? null, owner.workspaceId ?? null, parent, goal, details.purpose,
          details.minSuccessful, details.deadlineAt, timestamp(now), owner.actorKind, owner.actorId, eventKey, digest,
          owner.originTenantId, owner.originDomain, owner.originHomesParticipantId ?? null],
      );
      if (parent && prerequisites.length) {
        await transaction.execute(
          `INSERT INTO neo_task_dependencies (owner_key, parent_id, task_id, prerequisite_id)
           SELECT $1, $2, $3, unnest($4::text[])`,
          [owner.ownerKey, parent, id, prerequisites],
        );
      }
      return { id, version: 1, epoch: 1, state: "created" as const };
    });
  });
}

export function getNeoTask(db: AppDatabase, actor: NeoTaskActor, taskId: string) {
  return withOwner(db, actor, false, async (transaction, owner) => {
    const row = await loadTask(transaction, owner, taskId);
    return {
      id: row.id, purpose: row.purpose, state: row.state, version: row.state_version, epoch: row.execution_epoch,
      parentId: row.parent_id, goalId: row.goal_id,
      ancestorEpochs: await ancestorEpochs(transaction, row),
      hasUnresolvedEffect: (await transaction.queryOne<{ present: boolean }>(
        "SELECT neo_task_subtree_has_unknown_effect($1) AS present", [row.id],
      ))!.present,
      deadlineAt: row.deadline_at && new Date(row.deadline_at).toISOString(),
      waitReason: row.wait_reason, evidenceRef: row.evidence_ref,
      definition: {
        version: 1,
        completion: row.min_successful_children === null
          ? { kind: "verified_fact" } : { kind: "settled_children", minSuccessful: row.min_successful_children },
      } as TaskDefinition,
    };
  });
}

export function getNeoTaskHistory(db: AppDatabase, actor: NeoTaskActor, taskId: string, beforeVersion?: number) {
  return withOwner(db, actor, false, async (transaction, owner) => {
    await loadTask(transaction, owner, taskId);
    const events = await transaction.query<TaskEvent>(
      `SELECT task_id, state_version, execution_epoch, definition_version, from_state, to_state, operation, reason_code,
        actor_kind, occurred_at, recorded_at, deadline_at, min_successful_children, evidence_kind, evidence_ref FROM neo_task_events
       WHERE task_id = $1 AND owner_key = $2 AND ($3::integer IS NULL OR state_version < $3)
       ORDER BY state_version DESC LIMIT 100`,
      [taskId, owner.ownerKey, beforeVersion ?? null],
    );
    return events.map((event) => ({
      ...receipt(event), fromState: event.from_state, operation: event.operation, reasonCode: event.reason_code,
      actorKind: event.actor_kind, definitionVersion: event.definition_version,
      evidence: event.evidence_kind && event.evidence_ref ? { kind: event.evidence_kind, id: event.evidence_ref } : null,
      deadlineAt: event.deadline_at && new Date(event.deadline_at).toISOString(), minSuccessfulChildren: event.min_successful_children,
      occurredAt: new Date(event.occurred_at).toISOString(), recordedAt: new Date(event.recorded_at).toISOString(),
    }));
  });
}

type TransitionRequest = {
  taskId: string; requestId: string; expectedVersion: number; expectedEpoch?: number; expectedAncestorEpochs?: readonly TaskEpoch[];
};

export async function transitionNeoTask(db: AppDatabase, actor: NeoTaskActor, input: TransitionRequest & {
  action: CustomerAction;
}, now = new Date().toISOString()) {
  if (!["pause", "resume", "edit", "cancel"].includes(input.action.operation)) invalid("Invalid customer task operation.");
  return withOwner(db, actor, true, (transaction, owner) =>
    applyTaskTransition(transaction, owner, input, timestamp(now), false));
}

/** Trusted worker entry. Adapters supply references to facts they have already authenticated and persisted. */
export async function settleNeoTask(db: AppDatabase, input: TransitionRequest & {
  action: AdapterAction; expectedAncestorEpochs: readonly TaskEpoch[];
}, now = new Date().toISOString()) {
  if (!["start", "wait", "continue", "approval_declined", "approval_timeout", "wait_timeout", "reconcile", "resolve", "complete", "fail", "compensate", "expire"].includes(input.action.operation)) {
    invalid("Invalid worker task operation.");
  }
  if (!Array.isArray(input.expectedAncestorEpochs)) invalid("Worker settlement requires the task ancestor fence.");
  return withStoredTaskOwner(db, input.taskId, ["expire", "reconcile", "resolve"].includes(input.action.operation),
    (transaction, owner) => applyTaskTransition(transaction, owner, input, timestamp(now), true));
}

/** Wake work shares the task service's owner and graph locks before taking wake and queue locks. */
export function withNeoTaskWakeScope<T>(
  db: AppDatabase, taskId: string, actor: NeoTaskActor | undefined,
  action: (transaction: AppDatabase, scope: {
    task: TaskRow; ancestors: TaskEpoch[]; canWake: boolean;
    transition: (requestId: string, action: AdapterAction, now: string) => ReturnType<typeof applyTaskTransition>;
  }) => Promise<T>,
  options: { read?: boolean; skipLocked?: boolean; cascade?: boolean; allowWorkspaceExpiry?: boolean } = {},
) {
  const allowWorkspaceExpiry = !actor && options.allowWorkspaceExpiry === true;
  const locked = async (transaction: AppDatabase, owner: Owner) => {
    const checkWorkspaceWake = allowWorkspaceExpiry && owner.workspaceId !== undefined;
    const member = checkWorkspaceWake ? await transaction.queryOne(
      `SELECT member.id FROM neo_workspace_members member JOIN neo_workspace_roles role
         ON role.id = member.role_id AND role.workspace_id = member.workspace_id
       WHERE member.workspace_id = $1 AND member.user_id = $2 AND member.status = 'active'
       FOR SHARE OF member, role`, [owner.workspaceId, owner.actorId],
    ) : undefined;
    const liveUser = member && await transaction.queryOne(
      "SELECT id FROM users WHERE id = $1 AND identity_state = 'active' FOR SHARE", [owner.actorId],
    );
    const task = await lockTaskGraph(transaction, owner, taskId, options.cascade === true, options.skipLocked);
    const canWake = !checkWorkspaceWake || Boolean(liveUser && (await transaction.queryOne<{ allowed: boolean }>(
      "SELECT neo_task_wake_owner_authorized(task) AS allowed FROM neo_tasks task WHERE id = $1", [taskId],
    ))?.allowed);
    const ancestors = await ancestorEpochs(transaction, task);
    let version = task.state_version;
    let epoch = task.execution_epoch;
    return action(transaction, {
      task, ancestors, canWake,
      transition: async (requestId, action, now) => {
        if (!canWake && action.operation !== "expire") throw new NeoTaskError("forbidden", "Task access denied.");
        const result = await applyTaskTransition(transaction, owner, {
          taskId, expectedVersion: version, expectedEpoch: epoch,
          expectedAncestorEpochs: ancestors, requestId, action,
        }, timestamp(now), true);
        version = result.version;
        epoch = result.epoch;
        return result;
      },
    });
  };
  return actor ? withOwner(db, actor, !options.read, locked) : withStoredTaskOwner(db, taskId, allowWorkspaceExpiry, locked);
}

async function withStoredTaskOwner<T>(
  db: AppDatabase, taskId: string, allowDepartedMember: boolean, settle: (transaction: AppDatabase, owner: Owner) => Promise<T>,
): Promise<T> {
  const task = await db.queryOne<TaskRow>("SELECT * FROM neo_tasks WHERE id = $1", [reference(taskId)]);
  if (!task) throw new NeoTaskError("not_found", "Task not found.");
  if (task.tenant_id) {
    const workspaceId = task.tenant_id;
    if (!allowDepartedMember) {
      return await withOwner(db, { kind: "workspace", workspaceId, actorUserId: task.initiated_by_user_id }, true, settle);
    }
    try {
      return await db.transaction(async (transaction) => {
        const workspace = await transaction.queryOne(
          "SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE", [workspaceId],
        );
        if (!workspace) throw new NeoTaskError("forbidden", "Task access denied.");
        return await settle(transaction, {
          ownerKey: `workspace:${workspaceId}`, actorKind: "workspace_member", actorId: task.initiated_by_user_id,
          workspaceId, originTenantId: workspaceId, originDomain: "workspace",
        });
      });
    } catch (error) {
      return mapTaskError(error);
    }
  }
  const participantId = task.participant_id;
  if (!participantId) throw new NeoTaskError("forbidden", "Task access denied.");
  const user = await db.queryOne<{ phone_number: string }>("SELECT phone_number FROM users WHERE id = $1", [participantId]);
  if (!user || !canonicalParticipantPhoneKeyOf(user.phone_number)) throw new NeoTaskError("forbidden", "Task access denied.");
  try {
    return await withCanonicalParticipantLock(db, user.phone_number, async (transaction, phone) => {
      if (!await transaction.queryOne(
        "SELECT id FROM users WHERE id = $1 AND identity_state = 'active' AND phone_number = $2", [participantId, phone],
      ) || await isTaskOwnerErased(transaction, participantId)) throw new NeoTaskError("forbidden", "Task access denied.");
      return await settle(transaction, {
        ownerKey: task.owner_key, participantId, actorId: participantId, actorKind: "participant",
        originTenantId: task.origin_tenant_id, originDomain: task.origin_domain,
        originHomesParticipantId: task.origin_homes_participant_id ?? undefined,
      });
    });
  } catch (error) {
    return mapTaskError(error);
  }
}

async function applyTaskTransition(
  db: AppDatabase, owner: Owner, input: TransitionRequest & { action: CustomerAction | AdapterAction }, now: string, system: boolean,
) {
  const { action, taskId, expectedVersion } = input;
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || expectedVersion >= 2147483647) invalid("Invalid expected task version.");
  const eventKey = `request:${reference(input.requestId)}`;
  const details = action.operation === "edit" ? normaliseDetails(action.details, owner.actorKind === "workspace_member") : null;
  const waitReason = action.operation === "wait" ? action.reason : null;
  if (action.operation === "wait" && !Object.hasOwn(waitStates, action.reason)) invalid("Invalid task wait reason.");
  const supplied = "evidence" in action ? action.evidence : undefined;
  const expectedAncestorEpochs = input.expectedAncestorEpochs?.map(({ id, epoch }) => ({ id, epoch }));
  const reasonCode = action.operation === "cancel" ? action.reason ?? null : action.operation === "expire" ? "deadline_elapsed" : null;
  const digest = fingerprint({ expectedVersion, expectedEpoch: input.expectedEpoch, expectedAncestorEpochs, system,
    operation: action.operation, details, waitReason, evidence: supplied && { kind: supplied.kind, id: supplied.id }, reasonCode });
  const task = await lockTaskGraph(db, owner, taskId, ["cancel", "expire", "fail", "compensate"].includes(action.operation));
  const prior = await db.queryOne<TaskEvent>(
    "SELECT * FROM neo_task_events WHERE task_id = $1 AND owner_key = $2 AND event_key = $3", [task.id, owner.ownerKey, eventKey],
  );
  if (prior) return replay(prior, digest);
  if (task.state_version !== expectedVersion) throw new NeoTaskError("stale", "Task version changed. Reload the task.");
  if (input.expectedEpoch !== undefined && task.execution_epoch !== input.expectedEpoch) {
    throw new NeoTaskError("stale", "Task execution epoch changed. Reload the task.");
  }
  if (expectedAncestorEpochs !== undefined) {
    const current = await ancestorEpochs(db, task);
    if (current.length !== expectedAncestorEpochs.length || current.some(({ id, epoch }, index) =>
      id !== expectedAncestorEpochs[index]?.id || epoch !== expectedAncestorEpochs[index].epoch)) {
      throw new NeoTaskError("stale", "Task ancestor changed. Reload the task.");
    }
  }
  const event = await db.queryOne<{ id: string; state: TaskState; state_version: number; execution_epoch: number }>(
    `UPDATE neo_tasks SET state = neo_task_next_state(state, $4, $5, paused_from), state_version = state_version + 1,
      paused_from = CASE WHEN $4 = 'pause' THEN state WHEN $4 = 'edit' THEN paused_from END,
      wait_reason = CASE WHEN $4 = 'edit' THEN wait_reason ELSE $6 END,
      evidence_ref = $7, evidence_kind = $18, purpose = CASE WHEN $4 = 'edit' THEN $8 ELSE purpose END,
      min_successful_children = CASE WHEN $4 = 'edit' THEN $9 ELSE min_successful_children END,
      deadline_at = CASE WHEN $4 = 'edit' THEN $10 ELSE deadline_at END,
      changed_at = GREATEST(changed_at, $11::timestamptz), operation = $4,
      actor_id = $12, event_key = $13, request_fingerprint = $14, actor_kind = $15, event_occurred_at = $16::timestamptz, reason_code = $17
     WHERE id = $1 AND owner_key = $2 AND state_version = $3 RETURNING id, state, state_version, execution_epoch`,
    [task.id, owner.ownerKey, expectedVersion, action.operation, waitReason ? waitStates[waitReason] : null,
      waitReason, supplied ? reference(supplied.id) : null, details?.purpose ?? null, details?.minSuccessful ?? null, details?.deadlineAt ?? null,
      now, system ? null : owner.actorId, eventKey, digest, system ? "system" : owner.actorKind, now, reasonCode, supplied?.kind ?? null],
  );
  if (!event) throw new NeoTaskError("stale", "Task version changed. Reload the task.");
  return { id: event.id, state: event.state, version: event.state_version, epoch: event.execution_epoch };
}
