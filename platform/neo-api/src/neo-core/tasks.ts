import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import {
  isCanonicalParticipantContext, resolveCanonicalParticipant, withCanonicalParticipantLock,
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
type TaskAction =
  | { operation: "start" | "continue" | "reconcile" | "resolve" | "pause" | "resume" | "cancel" | "expire" | "fail" }
  | { operation: "wait"; reason: WaitReason }
  | { operation: "edit"; details: TaskDetails }
  | { operation: "complete"; evidenceRef?: string }
  | { operation: "compensate"; evidenceRef: string };

type Owner = { ownerKey: string; actorId: string; participantId?: string; workspaceId?: string };
type TaskRow = {
  id: string; parent_id: string | null; goal_id: string | null; purpose: string; state: TaskState;
  state_version: number; deadline_at: string | null; wait_reason: WaitReason | null;
  evidence_ref: string | null; min_successful_children: number | null;
};
type TaskEvent = {
  task_id: string; event_key: string; state_version: number; from_state: TaskState | null;
  to_state: TaskState; operation: string; occurred_at: string; request_fingerprint: string | null;
};
type TaskRevision = { id: string; version: number };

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
          ownerKey: `participant:${participant.userId}`, actorId: participant.userId, participantId: participant.userId,
        });
      });
    }
    return await db.transaction((transaction) => transaction.withAdvisoryLock(`neo-tasks:workspace:${actor.workspaceId}`, async () => {
      const context = await resolveNeoCoreTenantContext(transaction, {
        actorUserId: actor.actorUserId, workspaceId: actor.workspaceId,
        permission: write ? "programme.manage" : "programme.read", scope: { type: "workspace", ref: actor.workspaceId },
      });
      if (!await transaction.queryOne("SELECT id FROM users WHERE id = $1 AND identity_state = 'active'", [context.actorUserId])
        || await isTaskOwnerErased(transaction, context.actorUserId)) throw new NeoTaskError("forbidden", "Task access denied.");
      return await action(transaction, {
        ownerKey: `workspace:${context.workspaceId}`, actorId: context.actorUserId, workspaceId: context.workspaceId,
      });
    }));
  } catch (error) {
    if ((error as { code?: string }).code === "23514" || (error as { code?: string }).code === "23503") {
      throw new NeoTaskError("invalid", (error as Error).message);
    }
    throw error;
  }
}

async function isTaskOwnerErased(db: AppDatabase, participantId: string): Promise<boolean> {
  return Boolean(await db.queryOne("SELECT participant_id FROM neo_task_erased_participants WHERE participant_id = $1", [participantId]));
}

async function loadTask(db: AppDatabase, owner: Owner, taskId: string, lock = false): Promise<TaskRow> {
  const row = await db.queryOne<TaskRow>(
    `SELECT * FROM neo_tasks WHERE owner_key = $1 AND id = $2 ${lock ? "FOR UPDATE" : ""}`,
    [owner.ownerKey, reference(taskId)],
  );
  if (!row) throw new NeoTaskError("not_found", "Task not found.");
  return row;
}

function receipt(event: TaskEvent) {
  return { id: event.task_id, state: event.to_state, version: event.state_version };
}

function replay(event: TaskEvent, digest: string) {
  if (event.request_fingerprint !== digest) throw new NeoTaskError("conflict", "Task key is already used for a different request.");
  return receipt(event);
}

async function ancestorRevisions(db: AppDatabase, task: TaskRow): Promise<TaskRevision[]> {
  if (!task.parent_id) return [];
  return await db.query<TaskRevision>(
    `WITH RECURSIVE ancestors AS (
       SELECT id, parent_id, state_version, 1 AS distance FROM neo_tasks WHERE id = $1
       UNION ALL SELECT parent.id, parent.parent_id, parent.state_version, child.distance + 1
       FROM neo_tasks parent JOIN ancestors child ON parent.id = child.parent_id
     )
     SELECT id, state_version AS version FROM ancestors ORDER BY distance`,
    [task.parent_id],
  );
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
    const prior = await transaction.queryOne<TaskEvent>(
      "SELECT * FROM neo_task_events WHERE owner_key = $1 AND operation = 'create' AND event_key = $2",
      [owner.ownerKey, eventKey],
    );
    if (prior) return replay(prior, digest);
    const id = randomUUID();
    await transaction.execute(
      `INSERT INTO neo_tasks (id, participant_id, workspace_id, parent_id, goal_id, purpose, min_successful_children,
        deadline_at, state, state_version, changed_at, operation, actor_id, event_key, request_fingerprint)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'created', 1, $9, 'create', $10, $11, $12)`,
      [id, owner.participantId ?? null, owner.workspaceId ?? null, parent, goal, details.purpose,
        details.minSuccessful, details.deadlineAt, timestamp(now), owner.actorId, eventKey, digest],
    );
    if (parent && prerequisites.length) {
      await transaction.execute(
        `INSERT INTO neo_task_dependencies (owner_key, parent_id, task_id, prerequisite_id)
         SELECT $1, $2, $3, unnest($4::text[])`,
        [owner.ownerKey, parent, id, prerequisites],
      );
    }
    return { id, version: 1, state: "created" as const };
  });
}

export function getNeoTask(db: AppDatabase, actor: NeoTaskActor, taskId: string) {
  return withOwner(db, actor, false, async (transaction, owner) => {
    const row = await loadTask(transaction, owner, taskId);
    return {
      id: row.id, purpose: row.purpose, state: row.state, version: row.state_version,
      parentId: row.parent_id, goalId: row.goal_id,
      ancestorRevisions: await ancestorRevisions(transaction, row),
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
      `SELECT task_id, state_version, from_state, to_state, operation, occurred_at FROM neo_task_events
       WHERE task_id = $1 AND owner_key = $2 AND ($3::integer IS NULL OR state_version < $3)
       ORDER BY state_version DESC LIMIT 100`,
      [taskId, owner.ownerKey, beforeVersion ?? null],
    );
    return events.map((event) => ({
      ...receipt(event), fromState: event.from_state, operation: event.operation, at: new Date(event.occurred_at).toISOString(),
    }));
  });
}

/** Server adapters verify completion, compensation and wait evidence before proposing a transition. */
export function transitionNeoTask(db: AppDatabase, actor: NeoTaskActor, input: {
  taskId: string; requestId: string; expectedVersion: number; expectedAncestors?: readonly TaskRevision[]; action: TaskAction;
}, now = new Date().toISOString()) {
  const { action, taskId, expectedVersion } = input;
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || expectedVersion >= 2147483647) {
    invalid("Invalid expected task version.");
  }
  const eventKey = `request:${reference(input.requestId)}`;
  const details = action.operation === "edit" ? normaliseDetails(action.details, actor.kind === "workspace") : null;
  const waitReason = action.operation === "wait" ? action.reason : null;
  if (action.operation === "wait" && !Object.hasOwn(waitStates, action.reason)) invalid("Invalid task wait reason.");
  const evidence = action.operation === "complete" || action.operation === "compensate" ? action.evidenceRef : undefined;
  const evidenceRef = evidence === undefined ? null : reference(evidence);
  const expectedAncestors = input.expectedAncestors?.map(({ id, version }) => ({ id, version }));
  const digest = fingerprint({ expectedVersion, expectedAncestors, operation: action.operation, details, waitReason, evidenceRef });
  return withOwner(db, actor, true, async (transaction, owner) => {
    const task = await loadTask(transaction, owner, taskId, true);
    const prior = await transaction.queryOne<TaskEvent>(
      "SELECT * FROM neo_task_events WHERE task_id = $1 AND owner_key = $2 AND event_key = $3",
      [task.id, owner.ownerKey, eventKey],
    );
    if (prior) return replay(prior, digest);
    if (task.state_version !== expectedVersion) throw new NeoTaskError("stale", "Task version changed. Reload the task.");
    if (expectedAncestors !== undefined) {
      const current = await ancestorRevisions(transaction, task);
      if (current.length !== expectedAncestors.length || current.some(({ id, version }, index) =>
        id !== expectedAncestors[index]?.id || version !== expectedAncestors[index].version)) {
        throw new NeoTaskError("stale", "Task ancestor changed. Reload the task.");
      }
    }
    if (!["start", "continue", "reconcile", "resolve", "pause", "resume", "cancel", "expire", "fail",
      "wait", "edit", "complete", "compensate"].includes(action.operation)) invalid("Invalid task operation.");
    const event = await transaction.queryOne<{ id: string; state: TaskState; state_version: number }>(
      `UPDATE neo_tasks SET state = neo_task_next_state(state, $4, $5, paused_from), state_version = state_version + 1,
        paused_from = CASE WHEN $4 = 'pause' THEN state WHEN $4 = 'edit' THEN paused_from END,
        wait_reason = CASE WHEN $4 = 'edit' THEN wait_reason ELSE $6 END,
        evidence_ref = $7, purpose = CASE WHEN $4 = 'edit' THEN $8 ELSE purpose END,
        min_successful_children = CASE WHEN $4 = 'edit' THEN $9 ELSE min_successful_children END,
        deadline_at = CASE WHEN $4 = 'edit' THEN $10 ELSE deadline_at END,
        changed_at = $11, operation = $4, actor_id = $12, event_key = $13, request_fingerprint = $14
       WHERE id = $1 AND owner_key = $2 AND state_version = $3
       RETURNING id, state, state_version`,
      [task.id, owner.ownerKey, expectedVersion, action.operation, waitReason ? waitStates[waitReason] : null,
        waitReason, evidenceRef, details?.purpose ?? null, details?.minSuccessful ?? null, details?.deadlineAt ?? null,
        timestamp(now), owner.actorId, eventKey, digest],
    );
    if (!event) throw new NeoTaskError("stale", "Task version changed. Reload the task.");
    return { id: event.id, state: event.state, version: event.state_version };
  });
}
