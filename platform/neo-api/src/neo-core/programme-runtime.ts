import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { NEO_SCHEDULED_COMMAND, type OutboxCommand } from "../shared/durable-queue";
import type { NeoApplicationDefinition } from "./application-definition";
import {
  loadNeoApplicationDefinitionVersion,
  NeoApplicationLifecycleError,
} from "./application-lifecycle";
import {
  NeoTenantIsolationError,
  resolveNeoCoreTenantContext,
  resolveNeoProgrammeTenantContext,
  type NeoTenantIsolationErrorCode,
} from "./tenant-isolation";
import { resolveNeoPublicAccessToken, resolveNeoRegistrationFormAccess } from "./public-access";
import { hasCurrentReviewedNeoDocuments, refreshNeoMissingDocumentReminders } from "./document-collection";
import { canSubmitNeoDocumentCorrections, readNeoDocumentCorrections } from "./document-review-state";
import { parseProgrammeIsoInstant } from "./programme-iso-instant";
import { netPaymentForSlot, programmePaymentSlots, readPaymentSlotBalances } from "./programme-payment-balances";
import { scheduledActionProblem } from "./scheduled-action-rules";
import { auditUnsupportedNeoScheduleRules, cancelNeoScheduledActions, countOccupiedRegistrations, recordNeoScheduleEvent } from "./scheduled-actions";
import { cancelPendingApprovalRuns, loadLatestApprovalRun, startApprovalRun } from "./workflow-store";
import { insertNeoCoreAuditLog, recordNeoWorkspaceAuditEvent, withNeoWorkspaceAuditBatch } from "./workspace-audit";

export const NEO_PROGRAMME_LIFECYCLE_ACTIONS = {
  instanceCreated: "neo.programme_instance.created",
  instanceStatusChanged: "neo.programme_instance.status_changed",
  submissionCreated: "neo.programme_submission.created",
  submissionUpdated: "neo.programme_submission.updated",
  submissionTransitioned: "neo.programme_submission.transitioned",
  capacityChangeProposed: "neo.programme_capacity_change.proposed",
  capacityChangeDecided: "neo.programme_capacity_change.decided",
  paymentEventRecorded: "neo.programme_payment_event.recorded",
} as const;

export type NeoProgrammeInstanceStatus = "draft" | "open" | "paused" | "closed" | "archived";
export type NeoProgrammeSubmissionKind = "application" | "participant";
export type NeoProgrammeSubmissionStatus = "draft" | "submitted" | "under_review" | "changes_requested" | "approved" | "rejected" | "withdrawn";
export type NeoProgrammePaymentStatus = "not_recorded" | "pending" | "partially_paid" | "verified" | "failed" | "refund_required";
export type NeoProgrammePaymentEventStatus = "verified" | "failed" | "refunded";
export type NeoProgrammeCapacityChangeStatus = "proposed" | "approved" | "rejected";
export type NeoProgrammePermission = "workspace.read" | "programme.read" | "programme.manage" | "submission.read" | "submission.review" | "submission.approve" | "payment.read" | "payment.manage";

export type NeoProgrammeInstanceRecord = {
  id: string; workspaceId: string; definitionId: string; versionId: string; key: string; name: string;
  status: NeoProgrammeInstanceStatus; effectiveMaxApplications: number; timeZone: string; openedAt?: string; closesAt?: string;
  closedAt?: string; archivedAt?: string; createdByUserId: string; createdAt: string; updatedAt: string;
};
export type NeoProgrammeSubmissionRecord = {
  id: string; workspaceId: string; instanceId: string; kind: NeoProgrammeSubmissionKind;
  parentSubmissionId?: string; recordKey: string; participantIndex?: number; answers: Record<string, unknown>;
  status: NeoProgrammeSubmissionStatus; paymentStatus: NeoProgrammePaymentStatus; submittedAt?: string;
  decidedAt?: string; withdrawnAt?: string; createdByUserId: string | null;
  createdByActorType?: "public_token"; createdAt: string; updatedAt: string;
};
export type NeoProgrammeCapacityChangeRecord = {
  id: string; workspaceId: string; instanceId: string; proposedMaxApplications: number;
  status: NeoProgrammeCapacityChangeStatus; proposedByUserId: string; decidedByUserId?: string;
  decidedAt?: string; createdAt: string; updatedAt: string;
};
export type NeoProgrammePaymentEventRecord = {
  id: string; workspaceId: string; instanceId: string; submissionId: string; providerEventKey: string;
  status: NeoProgrammePaymentEventStatus; amountMinorUnits: number; currency: string; occurredAt: string; recordedAt: string;
};
export type NeoProgrammeCapacitySummary = {
  instanceId: string; definitionId: string; versionId: string; effectiveMaxApplications: number;
  occupiedApplications: number; acceptedApplications: number; reservedPlaces: number; availableApplications: number;
  acceptedParticipants: number; maxParticipants?: number; maxAmountMinorUnits?: number; acceptedAmountMinorUnits?: number;
  verifiedPaymentCount: number; refundRequiredCount: number;
};

export type NeoProgrammeRuntimeErrorCode = NeoTenantIsolationErrorCode | "conflict" | "invalid_transition" | "instance_closed" | "capacity_full" | "participant_limit" | "payment_mismatch" | "integrity_error";
export class NeoProgrammeRuntimeError extends Error {
  constructor(public readonly code: NeoProgrammeRuntimeErrorCode, message: string) {
    super(message);
    this.name = "NeoProgrammeRuntimeError";
  }
}

type InstanceRow = {
  id: string; workspace_id: string; definition_id: string; version_id: string; key: string; name: string;
  status: NeoProgrammeInstanceStatus; effective_max_applications: number; time_zone: string; opened_at: string | null; closes_at: string | null;
  schedule_deadline_revision: number;
  closed_at: string | null; archived_at: string | null; created_by_user_id: string; created_at: string; updated_at: string;
};
type SubmissionRow = {
  id: string; workspace_id: string; instance_id: string; kind: NeoProgrammeSubmissionKind; parent_submission_id: string | null;
  record_key: string; participant_index: number | null; answers_json: string; status: NeoProgrammeSubmissionStatus;
  payment_status: NeoProgrammePaymentStatus; submitted_at: string | null; decided_at: string | null; withdrawn_at: string | null;
  created_by_user_id: string | null; created_by_actor_type: "user" | "public_token"; created_at: string; updated_at: string;
};
type CapacityChangeRow = {
  id: string; workspace_id: string; instance_id: string; proposed_max_applications: number;
  status: NeoProgrammeCapacityChangeStatus; proposed_by_user_id: string; decided_by_user_id: string | null;
  decided_at: string | null; created_at: string; updated_at: string;
};
type PaymentEventRow = {
  id: string; workspace_id: string; instance_id: string; submission_id: string; provider_event_key: string;
  status: NeoProgrammePaymentEventStatus; amount_minor_units: number; currency: string; occurred_at: string; recorded_at: string;
};

const INSTANCE_TRANSITIONS: Record<NeoProgrammeInstanceStatus, readonly NeoProgrammeInstanceStatus[]> = {
  draft: ["open", "archived"],
  open: ["paused", "closed", "archived"],
  paused: ["open", "closed", "archived"],
  closed: ["archived"],
  archived: [],
};
const SUBMISSION_TRANSITIONS: Record<NeoProgrammeSubmissionStatus, readonly NeoProgrammeSubmissionStatus[]> = {
  draft: ["submitted", "withdrawn"],
  submitted: ["under_review", "changes_requested", "approved", "rejected", "withdrawn"],
  under_review: ["changes_requested", "approved", "rejected", "withdrawn"],
  changes_requested: ["submitted", "withdrawn"],
  approved: [],
  rejected: [],
  withdrawn: [],
};
const PARTICIPANT_OPEN_PARENT_STATUSES: readonly NeoProgrammeSubmissionStatus[] = ["draft", "submitted", "under_review", "changes_requested"];

export async function createProgrammeInstance(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; definitionId: string; versionId?: string; key: string; name: string;
  closesAt?: string; timeZone?: string; now?: string;
}): Promise<NeoProgrammeInstanceRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "definitionId", "versionId", "key", "name", "closesAt", "timeZone", "now"]), "Programme instance creation");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const definitionId = requiredText(input.definitionId, "Definition id", 200);
  const key = requiredKey(input.key, "Programme key");
  const name = requiredText(input.name, "Programme name", 160);
  const now = validateNow(input.now);
  const timeZone = validateProgrammeTimeZone(input.timeZone);
  const explicitDeadline = input.closesAt === undefined ? undefined : validateProgrammeDeadline(input.closesAt, timeZone);
  const definition = await db.queryOne<{ id: string; latest_version_id: string | null }>(
    "SELECT id, latest_version_id FROM neo_application_definitions WHERE workspace_id = $1 AND id = $2",
    [context.workspaceId, definitionId],
  );
  if (!definition) throw new NeoProgrammeRuntimeError("not_found", "Application definition not found.");
  const versionId = input.versionId === undefined ? definition.latest_version_id : requiredText(input.versionId, "Version id", 200);
  if (!versionId) throw new NeoProgrammeRuntimeError("conflict", "Publish an application definition version before creating a programme instance.");
  const replay = await loadVerifiedVersion(db, context.workspaceId, versionId);
  if (replay.version.definitionId !== definitionId) throw new NeoProgrammeRuntimeError("integrity_error", "Definition version does not belong to the selected application definition.");
  const { maxRecords: maxApplications, registrationClosesAt } = replay.compiled.definition.capacity;
  const closesAt = explicitDeadline ?? registrationClosesAt;
  const id = randomUUID();
  try {
    return await db.transaction(async (transaction) => {
      const existing = await transaction.queryOne<{ id: string }>("SELECT id FROM neo_programme_instances WHERE workspace_id = $1 AND key = $2", [context.workspaceId, key]);
      if (existing) throw new NeoProgrammeRuntimeError("conflict", "A programme instance with this key already exists in the workspace.");
      await transaction.execute(
        `INSERT INTO neo_programme_instances (
          id, workspace_id, definition_id, version_id, key, name, status, effective_max_applications,
          opened_at, closes_at, closed_at, archived_at, created_by_user_id, created_at, updated_at, time_zone
        ) VALUES ($1, $2, $3, $4, $5, $6, 'draft', $7, NULL, $8, NULL, NULL, $9, $10, $10, $11)`,
        [id, context.workspaceId, definitionId, versionId, key, name, maxApplications, closesAt ?? null, context.actorUserId, now, timeZone],
      );
      const record = mapInstanceRow(await loadInstanceRow(transaction, context.workspaceId, id));
      await insertNeoCoreAuditLog(transaction, context.workspaceId, {
        actor: { actorType: "user", actorId: context.actorUserId },
        action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.instanceCreated,
        entityType: "neo_programme_instance", entityId: id, before: null, after: instanceAuditSnapshot(record),
      });
      return record;
    });
  } catch (error) {
    // A concurrent create with the same key can race the pre-check and surface a unique violation.
    if (isUniqueViolation(error)) throw new NeoProgrammeRuntimeError("conflict", "A programme instance with this key already exists in the workspace.");
    throw error;
  }
}

export async function getProgrammeInstance(db: AppDatabase, input: { actorUserId: string; workspaceId: string; instanceId: string }): Promise<NeoProgrammeInstanceRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId"]), "Programme instance read");
  const context = await requireProgrammeContext(db, input, "programme.read", { instanceId: input.instanceId });
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  return mapInstanceRow(await loadInstanceRow(db, context.workspaceId, instanceId));
}

export async function listProgrammeInstances(db: AppDatabase, input: { actorUserId: string; workspaceId: string }): Promise<NeoProgrammeInstanceRecord[]> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId"]), "Programme instance list");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "programme.read");
  const rows = await db.query<InstanceRow>("SELECT * FROM neo_programme_instances WHERE workspace_id = $1 ORDER BY key ASC", [context.workspaceId]);
  return rows.map(mapInstanceRow);
}

export async function transitionProgrammeInstanceStatus(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; to: NeoProgrammeInstanceStatus; closesAt?: string; now?: string;
}): Promise<NeoProgrammeInstanceRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "to", "closesAt", "now"]), "Programme instance status change");
  const context = await requireProgrammeContext(db, input, "programme.manage", { instanceId: input.instanceId });
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const to = enumValue(input.to, "Instance status", ["draft", "open", "paused", "closed", "archived"] as const);
  const now = validateNow(input.now);
  return await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<InstanceRow>("SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [context.workspaceId, instanceId]);
    if (!row) throw new NeoProgrammeRuntimeError("not_found", "Programme instance not found.");
    const before = mapInstanceRow(row);
    const closesAt = input.closesAt === undefined ? undefined : validateProgrammeDeadline(input.closesAt, row.time_zone);
    if (before.status === "archived") throw new NeoProgrammeRuntimeError("conflict", "Archived programme instances are immutable.");
    if (before.status === to) {
      if (closesAt !== undefined && closesAt !== before.closesAt) {
        await transaction.execute("UPDATE neo_programme_instances SET closes_at = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4", [closesAt, now, context.workspaceId, instanceId]);
        const changed = mapInstanceRow(await loadInstanceRow(transaction, context.workspaceId, instanceId));
        if (changed.status === "open" || changed.status === "paused") {
          await refreshProgrammeDeadline(transaction, row, changed.closesAt, now);
        }
        await insertNeoCoreAuditLog(transaction, context.workspaceId, {
          actor: { actorType: "user", actorId: context.actorUserId }, action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.instanceStatusChanged,
          entityType: "neo_programme_instance", entityId: instanceId, before: instanceAuditSnapshot(before), after: instanceAuditSnapshot(changed),
        });
        return changed;
      }
      return before;
    }
    if (!INSTANCE_TRANSITIONS[before.status].includes(to)) throw new NeoProgrammeRuntimeError("invalid_transition", `Programme instance cannot move from ${before.status} to ${to}.`);
    const openedAt = to === "open" && !before.openedAt ? now : before.openedAt ?? null;
    const closedAt = to === "closed" ? now : before.closedAt ?? null;
    const archivedAt = to === "archived" ? now : before.archivedAt ?? null;
    await transaction.execute(
      `UPDATE neo_programme_instances SET status = $1, opened_at = $2, closes_at = $3, closed_at = $4, archived_at = $5, updated_at = $6
       WHERE workspace_id = $7 AND id = $8`,
      [to, openedAt, closesAt ?? before.closesAt ?? null, closedAt, archivedAt, now, context.workspaceId, instanceId],
    );
    if (to === "archived") {
      await cancelPendingApprovalRuns(transaction, { workspaceId: context.workspaceId, instanceId, now });
      await cancelUnsettledProgrammePayments(transaction, context.workspaceId, instanceId);
    }
    const updated = mapInstanceRow(await loadInstanceRow(transaction, context.workspaceId, instanceId));
    if (to === "closed" || to === "archived") {
      await cancelNeoScheduledActions(transaction, {
        workspaceId: context.workspaceId, instanceId, reason: to === "closed" ? "programme_closed" : "programme_archived", now,
      });
    } else if (to === "open" || (to === "paused" && closesAt !== undefined && closesAt !== before.closesAt)) {
      await refreshProgrammeDeadline(transaction, row, updated.closesAt, now, to === "open" && !before.openedAt);
    }
    await insertNeoCoreAuditLog(transaction, context.workspaceId, {
      actor: { actorType: "user", actorId: context.actorUserId }, action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.instanceStatusChanged,
      entityType: "neo_programme_instance", entityId: instanceId, before: instanceAuditSnapshot(before), after: instanceAuditSnapshot(updated),
    });
    return updated;
  });
}

async function refreshProgrammeDeadline(
  db: AppDatabase, instance: InstanceRow, closesAt: string | undefined, now: string, activating = false,
): Promise<void> {
  const { compiled } = await loadVerifiedVersion(db, instance.workspace_id, instance.version_id);
  const scope = scheduleScope(instance, compiled.definition);
  if (activating) await auditUnsupportedNeoScheduleRules(db, scope, now);
  const ruleKeys = compiled.definition.scheduledActions.filter((rule) =>
    rule.trigger.type === "before_deadline" && !scheduledActionProblem(compiled.definition, rule)).map(({ key }) => key);
  if (ruleKeys.length === 0) return;
  if (!closesAt) throw new NeoProgrammeRuntimeError("invalid_input", "Set a closing deadline before opening this programme.");
  if (closesAt === instance.closes_at && instance.schedule_deadline_revision > 0) return;
  await cancelNeoScheduledActions(db, {
    workspaceId: instance.workspace_id, instanceId: instance.id, ruleKeys, reason: "deadline_changed", now,
  });
  const generation = await db.queryOne<{ schedule_deadline_revision: number }>(
    `UPDATE neo_programme_instances SET schedule_deadline_revision = schedule_deadline_revision + 1
     WHERE workspace_id = $1 AND id = $2 RETURNING schedule_deadline_revision`,
    [instance.workspace_id, instance.id],
  );
  if (!generation) throw new NeoProgrammeRuntimeError("not_found", "Programme instance not found.");
  await recordNeoScheduleEvent(db, scope, {
    type: "deadline_changed", closesAt, revision: generation.schedule_deadline_revision, now,
  });
}

export async function closeNeoProgrammeFromScheduledAction(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; actionId: string; command: OutboxCommand; now: string;
}): Promise<boolean> {
  return await db.transaction(async (transaction) => {
    const instance = await transaction.queryOne<InstanceRow>(
      "SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [input.workspaceId, input.instanceId],
    );
    if (!instance || !["open", "paused"].includes(instance.status)) return false;
    const validClaim = await transaction.queryOne<{ id: string }>(
      `SELECT schedule.id FROM neo_scheduled_actions schedule JOIN outbox_commands command ON command.id = schedule.outbox_id
       WHERE schedule.workspace_id = $1 AND schedule.instance_id = $2 AND schedule.id = $3 AND schedule.version_id = $4
         AND command.tenant_id = schedule.workspace_id AND command.id = $5 AND command.command_type = $6
         AND command.status = 'processing' AND command.lease_owner = $7 AND command.lease_expires_at > $8
         AND schedule.due_at <= $8 AND schedule.submission_id IS NULL`,
      [input.workspaceId, input.instanceId, input.actionId, instance.version_id, input.command.id,
        NEO_SCHEDULED_COMMAND, input.command.leaseOwner ?? null, input.now],
    );
    if (!validClaim) return false;
    await transaction.execute(
      "UPDATE neo_programme_instances SET status = 'closed', closed_at = $1, updated_at = $1 WHERE workspace_id = $2 AND id = $3",
      [input.now, input.workspaceId, input.instanceId],
    );
    await cancelNeoScheduledActions(transaction, {
      workspaceId: input.workspaceId, instanceId: input.instanceId,
      reason: "programme_closed", exceptId: input.actionId, now: input.now,
    });
    const after = mapInstanceRow(await loadInstanceRow(transaction, input.workspaceId, input.instanceId));
    await recordNeoWorkspaceAuditEvent(transaction, {
      workspaceId: input.workspaceId, actor: { type: "system" }, action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.instanceStatusChanged,
      subjectType: "neo_programme_instance", subjectId: input.instanceId,
      metadata: { before: instanceAuditSnapshot(mapInstanceRow(instance)), after: instanceAuditSnapshot(after), scheduledActionId: input.actionId },
      now: input.now,
    });
    return true;
  });
}

function scheduleScope(instance: InstanceRow, definition: NeoApplicationDefinition) {
  return { workspaceId: instance.workspace_id, instanceId: instance.id, versionId: instance.version_id, timeZone: instance.time_zone, definition };
}

type ProgrammeSubmissionActor = { workspaceId: string } & (
  { actorUserId: string; publicFormSubmissionId?: undefined }
  | { actorUserId?: undefined; publicFormSubmissionId: string }
);
type CreateProgrammeSubmission = {
  instanceId: string; kind: NeoProgrammeSubmissionKind; parentSubmissionId?: string;
  recordKey?: string; participantIndex?: number; answers?: Record<string, unknown>; now?: string;
};

export async function createProgrammeSubmission(db: AppDatabase, input: CreateProgrammeSubmission & {
  actorUserId: string; workspaceId: string;
}): Promise<NeoProgrammeSubmissionRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "kind", "parentSubmissionId", "recordKey", "participantIndex", "answers", "now"]), "Programme submission creation");
  const context = await requireProgrammeContext(db, input, "programme.manage", { instanceId: input.instanceId });
  return await createSubmission(db, context, input);
}

export async function createStaffProgrammeFormApplication(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; formKey: string; recordKey: string; linkedRecordId?: string;
}) {
  const context = await requireProgrammeContext(db, input, "programme.manage", { instanceId: input.instanceId });
  return await createSubmission(db, context, {
    instanceId: input.instanceId, kind: "application", recordKey: input.recordKey,
  }, randomUUID(), { key: input.formKey, linkedRecordId: input.linkedRecordId });
}

export async function createPublicProgrammeApplication(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; recordKey: string; programmeToken: string;
}) {
  return await db.transaction(async (tx) => {
    await resolveNeoPublicAccessToken(tx, {
      token: input.programmeToken, workspaceId: input.workspaceId, scopeType: "programme", scopeRef: input.instanceId,
      requiredCapability: "form.submit", consume: true,
    });
    const submissionId = randomUUID();
    return await createSubmission(tx, { workspaceId: input.workspaceId, publicFormSubmissionId: submissionId }, {
      instanceId: input.instanceId, kind: "application", recordKey: input.recordKey,
    }, submissionId);
  });
}

async function createSubmission(
  db: AppDatabase, context: ProgrammeSubmissionActor, input: CreateProgrammeSubmission, generatedId: string = randomUUID(),
  staffForm?: { key: string; linkedRecordId?: string },
): Promise<NeoProgrammeSubmissionRecord> {
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const kind = enumValue(input.kind, "Submission kind", ["application", "participant"] as const);
  const now = validateNow(input.now);
  const answers = validateAnswers(input.answers ?? {});
  const answersJson = JSON.stringify(answers);
  if (answersJson.length > 131_072) throw new NeoProgrammeRuntimeError("invalid_input", "Submission answers are too large.");
  const parentSubmissionId = input.parentSubmissionId === undefined ? undefined : requiredText(input.parentSubmissionId, "Parent submission id", 200);
  if (kind === "application" && parentSubmissionId) throw new NeoProgrammeRuntimeError("invalid_input", "Applications cannot have a parent submission.");
  if (kind === "participant" && !parentSubmissionId) throw new NeoProgrammeRuntimeError("invalid_input", "Participants require an application parent.");
  try {
    return await db.transaction(async (transaction) => {
      const instance = await transaction.queryOne<InstanceRow>("SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [context.workspaceId, instanceId]);
      if (!instance) throw new NeoProgrammeRuntimeError("not_found", "Programme instance not found.");
      if (instance.status === "closed" || instance.status === "archived") throw new NeoProgrammeRuntimeError("instance_closed", "Programme instance is closed.");
      if (kind === "application" && context.publicFormSubmissionId) {
        const workspace = await transaction.queryOne(
          "SELECT id FROM neo_workspaces WHERE id = $1 AND status = 'active' FOR SHARE", [context.workspaceId],
        );
        if (!workspace || instance.status !== "open" || (instance.closes_at && instance.closes_at <= new Date().toISOString())) {
          throw new NeoProgrammeRuntimeError("instance_closed", "Programme registration is unavailable.");
        }
      }
      const definition = (await loadVerifiedVersion(transaction, context.workspaceId, instance.version_id)).compiled.definition;
      let id = generatedId;
      let recordKey: string;
      let participantIndex: number | undefined;
      if (kind === "application") {
        recordKey = input.recordKey === undefined ? definition.capacity.recordKey : requiredKey(input.recordKey, "Submission record key");
        if (recordKey !== definition.capacity.recordKey) throw new NeoProgrammeRuntimeError("invalid_input", "Application submission record key does not match the programme capacity record.");
        const linkedRecordKey = definition.capacity.linkedRecordKey;
        if (linkedRecordKey) {
          if (!staffForm?.linkedRecordId) throw new NeoProgrammeRuntimeError("invalid_input", "Select an existing record for this application.");
          id = requiredText(staffForm.linkedRecordId, "Linked record id", 200);
          await requireActiveLinkedRecord(transaction, context.workspaceId, instanceId, linkedRecordKey, id);
          // Sharing the source record's ID makes its application unique through the existing primary key.
        } else if (staffForm?.linkedRecordId !== undefined) {
          throw new NeoProgrammeRuntimeError("invalid_input", "This programme does not link applications to records.");
        }
        if (staffForm && !definition.forms.some((form) => form.key === staffForm.key && form.recordKey === recordKey)) {
          throw new NeoProgrammeRuntimeError("not_found", "Programme form not found.");
        }
      } else {
        const parent = await transaction.queryOne<SubmissionRow>("SELECT * FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3", [context.workspaceId, instanceId, parentSubmissionId!]);
        if (!parent || parent.kind !== "application") throw new NeoProgrammeRuntimeError("not_found", "Parent application submission not found.");
        if (!PARTICIPANT_OPEN_PARENT_STATUSES.includes(parent.status)) throw new NeoProgrammeRuntimeError("invalid_transition", "Participants cannot be added to a closed application.");
        recordKey = input.recordKey === undefined ? parent.record_key : requiredKey(input.recordKey, "Submission record key");
        if (recordKey !== parent.record_key) throw new NeoProgrammeRuntimeError("invalid_input", "Participant record key must match the parent application capacity record.");
        const form = await transaction.queryOne<{ ready_to_submit: boolean }>(
        "SELECT ready_to_submit FROM neo_form_drafts WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3",
        [context.workspaceId, instanceId, parent.id],
      );
      if (form && !form.ready_to_submit) {
        throw new NeoProgrammeRuntimeError("invalid_transition", "Update the participant through its registration form.");
      }
      const limit = definition.capacity.participantLimits.find((candidate) => candidate.recordKey === recordKey);
        if (!limit) throw new NeoProgrammeRuntimeError("participant_limit", "This programme does not define a participant limit for the record.");
        const active = await transaction.query<{ participant_index: number }>(
          "SELECT participant_index FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND parent_submission_id = $3 AND kind = 'participant' AND status NOT IN ('withdrawn', 'rejected')",
          [context.workspaceId, instanceId, parentSubmissionId],
        );
        const usedIndexes = new Set(active.map((row) => row.participant_index));
        if (input.participantIndex !== undefined) {
          participantIndex = integerValue(input.participantIndex, "Participant index", 0, 999);
        } else {
          // Reuse the lowest unused active index below maxPerRecord so a withdrawn/rejected
          // participant's slot (not only the highest) is reclaimed for a replacement.
          participantIndex = 0;
          while (usedIndexes.has(participantIndex)) participantIndex += 1;
        }
        if (active.length >= limit.maxPerRecord || participantIndex >= limit.maxPerRecord) throw new NeoProgrammeRuntimeError("participant_limit", "Participant limit has been reached for the application.");
        if (usedIndexes.has(participantIndex)) throw new NeoProgrammeRuntimeError("conflict", "A participant with this index is already active for the application.");
      }
      await transaction.execute(
        `INSERT INTO neo_programme_submissions (
          id, workspace_id, instance_id, kind, parent_submission_id, record_key, participant_index, answers_json,
          status, payment_status, submitted_at, decided_at, withdrawn_at, created_by_user_id, created_by_actor_type, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', 'not_recorded', NULL, NULL, NULL, $9, $10, $11, $11)`,
        [id, context.workspaceId, instanceId, kind, parentSubmissionId ?? null, recordKey, participantIndex ?? null, answersJson,
          context.actorUserId ?? null, context.publicFormSubmissionId ? "public_token" : "user", now],
      );
      if (staffForm) {
        await transaction.execute(
          "INSERT INTO neo_form_drafts (workspace_id, instance_id, submission_id, form_key) VALUES ($1, $2, $3, $4)",
          [context.workspaceId, instanceId, id, staffForm.key],
        );
      }
      const record = mapSubmissionRow(await loadSubmissionRow(transaction, context.workspaceId, id));
      await auditSubmission(transaction, context, {
        action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.submissionCreated,
        entityType: "neo_programme_submission", entityId: id, before: null, after: submissionAuditSnapshot(record),
      });
      return record;
    });
  } catch (error) {
    // Defense in depth: the instance row lock serializes participants, so the pre-check above
    // already rejects a duplicate index deterministically; map any residual unique violation.
    if (isUniqueViolation(error)) throw new NeoProgrammeRuntimeError("conflict", "A submission with the same identity or participant index already exists.");
    throw error;
  }
}

async function requireActiveLinkedRecord(db: AppDatabase, workspaceId: string, instanceId: string, recordKey: string, recordId: string) {
  const record = await db.queryOne(
    "SELECT id FROM neo_records WHERE workspace_id = $1 AND instance_id = $2 AND record_type = $3 AND id = $4 AND archived_at IS NULL",
    [workspaceId, instanceId, recordKey, recordId],
  );
  if (!record) throw new NeoProgrammeRuntimeError("not_found", "Linked record not found.");
}

export async function updateProgrammeSubmissionDraft(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; submissionId: string; answers: Record<string, unknown>; now?: string;
}): Promise<NeoProgrammeSubmissionRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "submissionId", "answers", "now"]), "Submission draft update");
  const context = await requireProgrammeContext(db, input, "programme.manage", { submissionId: input.submissionId });
  return await updateSubmissionDraft(db, context, input);
}

async function updateSubmissionDraft(db: AppDatabase, context: ProgrammeSubmissionActor, input: {
  submissionId: string; answers: Record<string, unknown>; now?: string;
}): Promise<NeoProgrammeSubmissionRecord> {
  const submissionId = requiredText(input.submissionId, "Submission id", 200);
  const answers = validateAnswers(input.answers);
  const answersJson = JSON.stringify(answers);
  if (answersJson.length > 131_072) throw new NeoProgrammeRuntimeError("invalid_input", "Submission answers are too large.");
  const now = validateNow(input.now);
  return await db.transaction(async (transaction) => {
    const located = await transaction.queryOne<{ instance_id: string }>("SELECT instance_id FROM neo_programme_submissions WHERE workspace_id = $1 AND id = $2", [context.workspaceId, submissionId]);
    if (!located) throw new NeoProgrammeRuntimeError("not_found", "Submission not found.");
    // Lock the instance first (consistent order with submission transitions) and reject edits on archived instances.
    const instance = await transaction.queryOne<InstanceRow>("SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [context.workspaceId, located.instance_id]);
    if (!instance) throw new NeoProgrammeRuntimeError("not_found", "Programme instance not found.");
    if (instance.status === "archived") throw new NeoProgrammeRuntimeError("conflict", "Archived programme instances are immutable.");
    const row = await transaction.queryOne<SubmissionRow>("SELECT * FROM neo_programme_submissions WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [context.workspaceId, submissionId]);
    if (!row) throw new NeoProgrammeRuntimeError("not_found", "Submission not found.");
    if (row.status !== "draft" && row.status !== "changes_requested") throw new NeoProgrammeRuntimeError("invalid_transition", "Only draft or changes-requested submissions can be edited.");
    const form = await transaction.queryOne<{ submission_id: string; ready_to_submit: boolean }>(
      "SELECT submission_id, ready_to_submit FROM neo_form_drafts WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3",
      [context.workspaceId, instance.id, row.parent_submission_id ?? submissionId],
    );
    if (form && (form.submission_id === submissionId || !form.ready_to_submit)) {
      throw new NeoProgrammeRuntimeError("invalid_transition", "Update this draft through its registration form.");
    }
    const before = mapSubmissionRow(row);
    await transaction.execute("UPDATE neo_programme_submissions SET answers_json = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4", [answersJson, now, context.workspaceId, submissionId]);
    await refreshNeoMissingDocumentReminders(transaction, { workspaceId: context.workspaceId, instanceId: instance.id, submissionId }, now);
    const updated = mapSubmissionRow(await loadSubmissionRow(transaction, context.workspaceId, submissionId));
    await auditSubmission(transaction, context, {
      action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.submissionUpdated,
      entityType: "neo_programme_submission", entityId: submissionId, before: submissionAuditSnapshot(before), after: submissionAuditSnapshot(updated),
    });
    return updated;
  });
}

export async function transitionProgrammeSubmissionStatus(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; submissionId: string; to: NeoProgrammeSubmissionStatus; now?: string;
}): Promise<NeoProgrammeSubmissionRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "submissionId", "to", "now"]), "Submission status change");
  const submissionId = requiredText(input.submissionId, "Submission id", 200);
  const to = enumValue(input.to, "Submission status", ["draft", "submitted", "under_review", "changes_requested", "approved", "rejected", "withdrawn"] as const);
  const permission: NeoProgrammePermission = to === "submitted" || to === "withdrawn" || to === "draft"
    ? "programme.manage"
    : to === "approved" ? "submission.approve" : "submission.review";
  const workspaceId = requiredText(input.workspaceId, "Workspace id", 200);
  const initial = await db.queryOne<{ instance_id: string; definition_id: string; version_id: string; kind: NeoProgrammeSubmissionKind; record_key: string }>(
    `SELECT s.instance_id, s.kind, s.record_key, i.definition_id, i.version_id FROM neo_programme_submissions s
     JOIN neo_programme_instances i ON i.workspace_id = s.workspace_id AND i.id = s.instance_id
     WHERE s.workspace_id = $1 AND s.id = $2`,
    [workspaceId, submissionId],
  );
  let context: Awaited<ReturnType<typeof requireTenantContext>>;
  try {
    context = await requireTenantContext(db, input.actorUserId, workspaceId, permission);
  } catch (error) {
    if (!(error instanceof NeoProgrammeRuntimeError) || error.code !== "forbidden" || initial?.kind !== "application") throw error;
    context = await requireTenantContext(db, input.actorUserId, workspaceId, permission, { type: "application", ref: initial.definition_id });
    const { compiled } = await loadVerifiedVersion(db, workspaceId, initial.version_id);
    if (!compiled.definition.workflow.approvals?.some((policy) => policy.recordKey === initial.record_key)) throw error;
  }
  if (!initial) throw new NeoProgrammeRuntimeError("not_found", "Submission not found.");
  return await transitionSubmission(db, context, initial.instance_id, submissionId, to, input.now);
}

/** An application whose programme and submission rows this transaction has locked, with its form marked ready. */
type PreparedApplication = { instance: InstanceRow; row: SubmissionRow; definition: NeoApplicationDefinition };

async function transitionSubmission(
  db: AppDatabase, context: ProgrammeSubmissionActor, instanceId: string, submissionId: string, to: NeoProgrammeSubmissionStatus, requestedAt?: string,
  prepared?: PreparedApplication,
): Promise<NeoProgrammeSubmissionRecord> {
  return await db.transaction(async (transaction) => {
    const instance = prepared?.instance ?? await transaction.queryOne<InstanceRow>("SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [context.workspaceId, instanceId]);
    if (!instance) throw new NeoProgrammeRuntimeError("not_found", "Programme instance not found.");
    // Archived instances reject every submission transition (including withdrawal): the lifecycle is terminal.
    if (instance.status === "archived") throw new NeoProgrammeRuntimeError("conflict", "Archived programme instances are immutable.");
    const row = prepared?.row ?? await transaction.queryOne<SubmissionRow>(
      "SELECT * FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 FOR UPDATE",
      [context.workspaceId, instanceId, submissionId],
    );
    if (!row) throw new NeoProgrammeRuntimeError("not_found", "Submission not found.");
    const now = validateNow(requestedAt);
    const before = mapSubmissionRow(row);
    if (before.status === to) return before;
    const definition = prepared?.definition ?? (before.kind === "application" || to === "withdrawn" || to === "rejected"
      ? (await loadVerifiedVersion(transaction, context.workspaceId, instance.version_id)).compiled.definition
      : undefined);
    const approvalPolicy = before.kind === "application"
      ? definition?.workflow.approvals?.find((policy) => policy.recordKey === before.recordKey)
      : undefined;
    if (approvalPolicy && (to === "approved" || to === "rejected" || to === "changes_requested")) {
      const run = await loadLatestApprovalRun(transaction, context.workspaceId, submissionId);
      if (run?.status !== to) throw new NeoProgrammeRuntimeError("invalid_transition", "The configured workflow must decide this submission.");
    }
    if (!SUBMISSION_TRANSITIONS[before.status].includes(to)) throw new NeoProgrammeRuntimeError("invalid_transition", `Submission cannot move from ${before.status} to ${to}.`);
    if (row.parent_submission_id) {
      const form = await transaction.queryOne<{ ready_to_submit: boolean }>(
        "SELECT ready_to_submit FROM neo_form_drafts WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3",
        [context.workspaceId, instance.id, row.parent_submission_id],
      );
      if (form && !form.ready_to_submit) {
        throw new NeoProgrammeRuntimeError("invalid_transition", "Manage this participant through its registration form.");
      }
    }
    if (row.kind === "participant" && to !== "withdrawn") {
      const parent = await transaction.queryOne<{ status: NeoProgrammeSubmissionStatus }>(
        "SELECT status FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3",
        [context.workspaceId, instance.id, row.parent_submission_id],
      );
      if (!parent) throw new NeoProgrammeRuntimeError("not_found", "Parent application submission not found.");
      if (!PARTICIPANT_OPEN_PARENT_STATUSES.includes(parent.status)) {
        throw new NeoProgrammeRuntimeError("invalid_transition", "Participants cannot transition while the parent application is withdrawn, rejected or approved.");
      }
    }
    if (to === "approved" && approvalPolicy && definition) {
      if (approvalPolicy.requiresVerifiedPayment) {
        const balances = await readPaymentSlotBalances(transaction, [context.workspaceId, instance.id, submissionId]);
        if (programmePaymentSlots(definition).some((slot) => netPaymentForSlot(balances, slot) < slot.amountMinorUnits)) {
          throw new NeoProgrammeRuntimeError("invalid_transition", "Complete verified payment before approving this submission.");
        }
      }
      if (approvalPolicy.requiredReviewedDocumentFields && !await hasCurrentReviewedNeoDocuments(
        transaction, { workspaceId: context.workspaceId, instanceId: instance.id, submissionId },
        definition, approvalPolicy.requiredReviewedDocumentFields, now,
      )) {
        throw new NeoProgrammeRuntimeError("invalid_transition", "Accept the current submitted documents before approving this submission.");
      }
    }
    let reachedCapacity = false;
    if (to === "submitted") {
      if (instance.status !== "open") throw new NeoProgrammeRuntimeError("instance_closed", "Programme instance is not open for submissions.");
      assertRegistrationWindowOpen(instance, now);
      if (before.kind === "application") {
        const linkedRecordKey = definition?.capacity.linkedRecordKey;
        if (linkedRecordKey) await requireActiveLinkedRecord(transaction, context.workspaceId, instanceId, linkedRecordKey, submissionId);
        const form = prepared ? { ready_to_submit: true } : await transaction.queryOne<{ ready_to_submit: boolean }>(
          "SELECT ready_to_submit FROM neo_form_drafts WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3",
          [context.workspaceId, instance.id, submissionId],
        );
        if (form) {
          if (!form.ready_to_submit) throw new NeoProgrammeRuntimeError("invalid_transition", "Complete and submit the registration form.");
          await transaction.execute(
            "UPDATE neo_form_drafts SET ready_to_submit = FALSE WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3",
            [context.workspaceId, instance.id, submissionId],
          );
        }
        const occupied = await countOccupiedRegistrations(transaction, context.workspaceId, instance.id, submissionId);
        if (occupied >= instance.effective_max_applications) throw new NeoProgrammeRuntimeError("capacity_full", "Programme capacity is full.");
        reachedCapacity = before.status === "draft" && occupied + 1 >= instance.effective_max_applications;
        const limit = definition!.capacity.participantLimits.find((candidate) => candidate.recordKey === before.recordKey);
        if (limit) {
          const participants = await transaction.queryOne<{ count: number }>(
            "SELECT COUNT(*) AS count FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND parent_submission_id = $3 AND kind = 'participant' AND status NOT IN ('withdrawn', 'rejected')",
            [context.workspaceId, instance.id, submissionId],
          );
          const count = participants?.count ?? 0;
          if (count < limit.minPerRecord || count > limit.maxPerRecord) {
            throw new NeoProgrammeRuntimeError("participant_limit", `Application requires between ${limit.minPerRecord} and ${limit.maxPerRecord} participants; found ${count}.`);
          }
        }
      }
    }
    const submittedAt = to === "submitted" ? now : before.submittedAt ?? null;
    const decidedAt = to === "approved" || to === "rejected" ? now : before.decidedAt ?? null;
    const withdrawnAt = to === "withdrawn" ? now : before.withdrawnAt ?? null;
    const rowAfter = (await transaction.queryOne<SubmissionRow>(
      `UPDATE neo_programme_submissions SET status = $1, submitted_at = $2, decided_at = $3, withdrawn_at = $4, updated_at = $5,
         first_submitted_at = CASE WHEN submitted_at IS NULL THEN $2 ELSE first_submitted_at END
       WHERE workspace_id = $6 AND id = $7 RETURNING *`,
      [to, submittedAt, decidedAt, withdrawnAt, now, context.workspaceId, submissionId],
    ))!;
    if (to === "submitted" && approvalPolicy && definition) {
      await startApprovalRun(transaction, {
        workspaceId: context.workspaceId, instanceId: instance.id, submissionId,
        versionId: instance.version_id,
        definition, policy: approvalPolicy, answers: before.answers, now,
      });
    }
    if (to === "withdrawn" && approvalPolicy) {
      await cancelPendingApprovalRuns(transaction, { workspaceId: context.workspaceId, instanceId: instance.id, submissionId, now });
    }
    let updated = mapSubmissionRow(rowAfter);
    if (to === "withdrawn" || to === "rejected") {
      await cancelUnsettledProgrammePayments(transaction, context.workspaceId, instance.id, submissionId);
      updated = await reconcileSubmissionPaymentStatus(transaction, context.workspaceId, rowAfter, resolveRequiredTotalMinorUnits(definition!), now);
    }
    if (before.kind === "application" && definition) {
      if (to === "withdrawn" || to === "rejected") {
        await cancelNeoScheduledActions(transaction, {
          workspaceId: context.workspaceId, instanceId: instance.id, submissionId, reason: "submission_ended", now,
        });
      }
      if (instance.status === "open" || instance.status === "paused") {
        const scope = scheduleScope(instance, definition);
        await recordNeoScheduleEvent(transaction, scope, {
          type: "submission_transition", submissionId, status: updated.status, firstSubmission: to === "submitted" && !before.submittedAt, now,
        });
        if (reachedCapacity) {
          await recordNeoScheduleEvent(transaction, scope, { type: "capacity_reached", transitionKey: submissionId, now });
        }
      }
    }
    await auditSubmission(transaction, context, {
      action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.submissionTransitioned,
      entityType: "neo_programme_submission", entityId: submissionId, before: submissionAuditSnapshot(before), after: submissionAuditSnapshot(updated),
    });
    return updated;
  });
}

/**
 * Finish a form after the form service validated the saved answers in the same transaction.
 * The preparation flag cannot be set through the general programme APIs.
 */
export async function commitPreparedProgrammeForm(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; submissionId: string; roster: ReadonlyArray<Record<string, unknown>>;
  /** The published version the answers were validated against. */
  version?: { id: string; definition: NeoApplicationDefinition };
} & ({ actorUserId: string } | { token: string; validatedDocumentOmissions?: readonly string[] })): Promise<NeoProgrammeSubmissionRecord> {
  return await withNeoWorkspaceAuditBatch(db, input.workspaceId, async (transaction) => {
    const publicAccess = "token" in input;
    const replacement = publicAccess ? await resolveNeoRegistrationFormAccess(transaction, input) : undefined;
    const member = "actorUserId" in input
      ? await requireProgrammeContext(transaction, { actorUserId: input.actorUserId, workspaceId: input.workspaceId }, "programme.manage", { instanceId: input.instanceId })
      : undefined;
    if (!publicAccess && !member) throw new NeoProgrammeRuntimeError("not_found", "Programme form not found.");
    const workspaceId = input.workspaceId;
    const instance = await transaction.queryOne<InstanceRow>(
      `SELECT i.* FROM neo_programme_instances i WHERE i.workspace_id = $1 AND i.id = $2 AND EXISTS (
         SELECT 1 FROM neo_form_drafts f WHERE f.workspace_id = i.workspace_id AND f.instance_id = i.id AND f.submission_id = $3
       ) FOR UPDATE OF i`,
      [workspaceId, input.instanceId, input.submissionId],
    );
    if (!instance) throw new NeoProgrammeRuntimeError("not_found", "Programme instance not found.");
    if (publicAccess && replacement) {
      const current = await resolveNeoRegistrationFormAccess(transaction, input);
      if (!current || !canSubmitNeoDocumentCorrections(current, input.validatedDocumentOmissions)) {
        throw new NeoProgrammeRuntimeError("invalid_transition", "Replace the requested documents before submitting.");
      }
    }
    const application = await transaction.queryOne<SubmissionRow & { ready_to_submit: boolean }>(
      `SELECT s.*, f.ready_to_submit FROM neo_form_drafts f
       JOIN neo_programme_submissions s ON s.workspace_id = f.workspace_id AND s.instance_id = f.instance_id AND s.id = f.submission_id
       WHERE f.workspace_id = $1 AND f.instance_id = $2 AND f.submission_id = $3 AND s.kind = 'application' FOR UPDATE OF s`,
      [workspaceId, input.instanceId, input.submissionId],
    );
    if (!application) {
      throw new NeoProgrammeRuntimeError("not_found", "Programme form not found.");
    }
    if (member && application.created_by_user_id !== member.actorUserId) {
      const corrections = await readNeoDocumentCorrections(transaction, input);
      if (!corrections?.recovery || !corrections.canResubmit) {
        throw new NeoProgrammeRuntimeError("not_found", "Programme form not found.");
      }
    }
    const context: ProgrammeSubmissionActor = publicAccess
      ? { workspaceId, publicFormSubmissionId: input.submissionId }
      : { workspaceId, actorUserId: member!.actorUserId };
    const now = new Date().toISOString();
    if (application.status === "submitted") {
      return await transitionSubmission(transaction, context, input.instanceId, input.submissionId, "submitted", now);
    }
    if (!application.ready_to_submit || (application.status !== "draft" && application.status !== "changes_requested")) {
      throw new NeoProgrammeRuntimeError("invalid_transition", "Complete and submit the registration form.");
    }
    const existing = await transaction.query<{ id: string; participant_index: number }>(
      `SELECT id, participant_index FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2
       AND parent_submission_id = $3 AND kind = 'participant' AND status NOT IN ('withdrawn', 'rejected') ORDER BY participant_index`,
      [workspaceId, input.instanceId, input.submissionId],
    );
    const previous = new Map(existing.map((row) => [row.participant_index, row.id]));
    for (const row of existing) {
      if (row.participant_index >= input.roster.length) await transitionSubmission(transaction, context, input.instanceId, row.id, "withdrawn", now);
    }
    const definition = input.version?.id === instance.version_id
      ? input.version.definition
      : (await loadVerifiedVersion(transaction, workspaceId, instance.version_id)).compiled.definition;
    const prepared = { instance, row: application, definition };
    for (let index = 0; index < input.roster.length;) {
      const existingId = previous.get(index);
      if (existingId) {
        await updateSubmissionDraft(transaction, context, { submissionId: existingId, answers: input.roster[index]!, now });
        index += 1;
        continue;
      }
      const first = index;
      while (index < input.roster.length && !previous.has(index)) index += 1;
      await createParticipants(transaction, context, prepared, input.roster.slice(first, index), first, now);
    }
    return await transitionSubmission(transaction, context, input.instanceId, input.submissionId, "submitted", now, prepared);
  });
}

/**
 * Adds neighbouring roster rows of a prepared form with one insert. The caller has locked the programme, found the
 * application open and its form ready, and passes only participant indexes that are free.
 */
async function createParticipants(
  transaction: AppDatabase, context: ProgrammeSubmissionActor, { instance, row: parent, definition }: PreparedApplication,
  roster: ReadonlyArray<Record<string, unknown>>, firstIndex: number, now: string,
): Promise<void> {
  const limit = definition.capacity.participantLimits.find((candidate) => candidate.recordKey === parent.record_key);
  const players = roster.map((raw, offset) => {
    const answersJson = JSON.stringify(validateAnswers(raw));
    if (answersJson.length > 131_072) throw new NeoProgrammeRuntimeError("invalid_input", "Submission answers are too large.");
    if (instance.status === "closed" || instance.status === "archived") throw new NeoProgrammeRuntimeError("instance_closed", "Programme instance is closed.");
    if (!limit) throw new NeoProgrammeRuntimeError("participant_limit", "This programme does not define a participant limit for the record.");
    const participantIndex = integerValue(firstIndex + offset, "Participant index", 0, 999);
    if (participantIndex >= limit.maxPerRecord) throw new NeoProgrammeRuntimeError("participant_limit", "Participant limit has been reached for the application.");
    return { id: randomUUID(), participantIndex, answersJson };
  });
  let rows: SubmissionRow[];
  try {
    rows = await transaction.query<SubmissionRow>(
      `INSERT INTO neo_programme_submissions (
        id, workspace_id, instance_id, kind, parent_submission_id, record_key, participant_index, answers_json,
        status, payment_status, created_by_user_id, created_by_actor_type, created_at, updated_at
      ) SELECT player.id, $1, $2, 'participant', $3, $4, player.participant_index, player.answers_json,
        'draft', 'not_recorded', $5, $6, $7, $7
      FROM unnest($8::text[], $9::int[], $10::text[]) AS player(id, participant_index, answers_json)
      RETURNING *`,
      [context.workspaceId, instance.id, parent.id, parent.record_key, context.actorUserId ?? null,
        context.publicFormSubmissionId ? "public_token" : "user", now,
        players.map(({ id }) => id), players.map(({ participantIndex }) => participantIndex), players.map(({ answersJson }) => answersJson)],
    );
  } catch (error) {
    if (isUniqueViolation(error)) throw new NeoProgrammeRuntimeError("conflict", "A submission with the same identity or participant index already exists.");
    throw error;
  }
  for (const row of rows.sort((left, right) => left.participant_index! - right.participant_index!)) {
    await auditSubmission(transaction, context, {
      action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.submissionCreated,
      entityType: "neo_programme_submission", entityId: row.id, before: null, after: submissionAuditSnapshot(mapSubmissionRow(row)),
    });
  }
}

async function auditSubmission(db: AppDatabase, context: ProgrammeSubmissionActor, event: {
  action: string; entityType: string; entityId: string; before: unknown; after: unknown;
}): Promise<void> {
  if (context.publicFormSubmissionId !== undefined) {
    await recordNeoWorkspaceAuditEvent(db, {
      workspaceId: context.workspaceId, actor: { type: "public_token" },
      action: event.action, subjectType: event.entityType, subjectId: event.entityId,
      metadata: { before: event.before, after: event.after, formSubmissionId: context.publicFormSubmissionId },
    });
  } else {
    await insertNeoCoreAuditLog(db, context.workspaceId, { ...event, actor: { actorType: "user", actorId: context.actorUserId } });
  }
}

export async function getProgrammeSubmission(db: AppDatabase, input: { actorUserId: string; workspaceId: string; submissionId: string }): Promise<NeoProgrammeSubmissionRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "submissionId"]), "Submission read");
  const context = await requireProgrammeContext(db, input, "submission.read", { submissionId: input.submissionId });
  const submissionId = requiredText(input.submissionId, "Submission id", 200);
  return mapSubmissionRow(await loadSubmissionRow(db, context.workspaceId, submissionId));
}

export async function getProgrammeCapacitySummary(db: AppDatabase, input: { actorUserId: string; workspaceId: string; instanceId: string }): Promise<NeoProgrammeCapacitySummary> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId"]), "Programme capacity summary");
  const context = await requireProgrammeContext(db, input, "programme.read", { instanceId: input.instanceId });
  if (!context.authorization.permissions.includes("payment.read")) {
    throw new NeoProgrammeRuntimeError("forbidden", "Access denied.");
  }
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const instance = await loadInstanceRow(db, context.workspaceId, instanceId);
  const replay = await loadVerifiedVersion(db, context.workspaceId, instance.version_id);
  const definition = replay.compiled.definition;
  // All counters in one statement so a concurrent approval cannot double-count across queries.
  const counters = await db.queryOne<{ occupied: number; accepted: number; participants: number; verified: number; refund_required: number }>(
    `SELECT
       COUNT(*) FILTER (WHERE s.kind = 'application' AND s.status IN ('submitted', 'under_review', 'changes_requested')) AS occupied,
       COUNT(*) FILTER (WHERE s.kind = 'application' AND s.status = 'approved') AS accepted,
       (SELECT COUNT(*) FROM neo_programme_submissions participant
          JOIN neo_programme_submissions application ON application.workspace_id = participant.workspace_id
            AND application.instance_id = participant.instance_id AND application.id = participant.parent_submission_id
        WHERE participant.workspace_id = $1 AND participant.instance_id = $2 AND participant.kind = 'participant'
          AND application.kind = 'application' AND application.status = 'approved'
          AND participant.status NOT IN ('withdrawn', 'rejected')) AS participants,
       COUNT(*) FILTER (WHERE s.payment_status = 'verified') AS verified,
       COUNT(*) FILTER (WHERE s.payment_status = 'refund_required') AS refund_required
     FROM neo_programme_submissions s
     WHERE s.workspace_id = $1 AND s.instance_id = $2`,
    [context.workspaceId, instanceId],
  );
  const occupiedCount = counters?.occupied ?? 0;
  const acceptedCount = counters?.accepted ?? 0;
  const used = occupiedCount + acceptedCount;
  const participantLimit = definition.capacity.participantLimits.find((limit) => limit.recordKey === definition.capacity.recordKey);
  return {
    instanceId: instance.id,
    definitionId: instance.definition_id,
    versionId: instance.version_id,
    effectiveMaxApplications: instance.effective_max_applications,
    occupiedApplications: occupiedCount,
    acceptedApplications: acceptedCount,
    reservedPlaces: occupiedCount,
    availableApplications: Math.max(0, instance.effective_max_applications - used),
    acceptedParticipants: counters?.participants ?? 0,
    ...(participantLimit ? { maxParticipants: instance.effective_max_applications * participantLimit.maxPerRecord } : {}),
    ...(definition.capacity.maxAmountMinorUnits !== undefined ? { maxAmountMinorUnits: definition.capacity.maxAmountMinorUnits } : {}),
    acceptedAmountMinorUnits: resolveRequiredTotalMinorUnits(definition) * acceptedCount,
    verifiedPaymentCount: counters?.verified ?? 0,
    refundRequiredCount: counters?.refund_required ?? 0,
  };
}

function assertConfiguredCapacityCeiling(capacity: NeoApplicationDefinition["capacity"], proposed: number): void {
  if (capacity.enforceMaxRecords && proposed > capacity.maxRecords) {
    throw new NeoProgrammeRuntimeError("conflict", "Capacity cannot exceed the published maximum.");
  }
}

export async function proposeProgrammeCapacityChange(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; proposedMaxApplications: number; now?: string;
}): Promise<NeoProgrammeCapacityChangeRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "proposedMaxApplications", "now"]), "Capacity change proposal");
  const context = await requireProgrammeContext(db, input, "programme.manage", { instanceId: input.instanceId });
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const proposed = integerValue(input.proposedMaxApplications, "Proposed max applications", 1, 100_000);
  const now = validateNow(input.now);
  const id = randomUUID();
  return await db.transaction(async (transaction) => {
    const instance = await transaction.queryOne<InstanceRow>("SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [context.workspaceId, instanceId]);
    if (!instance) throw new NeoProgrammeRuntimeError("not_found", "Programme instance not found.");
    if (instance.status === "archived" || instance.status === "closed") throw new NeoProgrammeRuntimeError("conflict", "Capacity cannot be changed on archived or closed programme instances.");
    const { compiled } = await loadVerifiedVersion(transaction, context.workspaceId, instance.version_id);
    assertConfiguredCapacityCeiling(compiled.definition.capacity, proposed);
    const pending = await transaction.queryOne<{ id: string }>("SELECT id FROM neo_programme_capacity_changes WHERE workspace_id = $1 AND instance_id = $2 AND status = 'proposed'", [context.workspaceId, instanceId]);
    if (pending) throw new NeoProgrammeRuntimeError("conflict", "A capacity change proposal is already pending for this programme instance.");
    await transaction.execute(
      `INSERT INTO neo_programme_capacity_changes (
        id, workspace_id, instance_id, proposed_max_applications, status, proposed_by_user_id, decided_by_user_id, decided_at, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'proposed', $5, NULL, NULL, $6, $6)`,
      [id, context.workspaceId, instanceId, proposed, context.actorUserId, now],
    );
    const record = mapCapacityChangeRow(await loadCapacityChangeRow(transaction, context.workspaceId, id));
    await insertNeoCoreAuditLog(transaction, context.workspaceId, {
      actor: { actorType: "user", actorId: context.actorUserId }, action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.capacityChangeProposed,
      entityType: "neo_programme_capacity_change", entityId: id, before: null, after: capacityChangeAuditSnapshot(record),
    });
    return record;
  });
}

export async function decideProgrammeCapacityChange(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; changeId: string; decision: "approved" | "rejected"; now?: string;
}): Promise<NeoProgrammeCapacityChangeRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "changeId", "decision", "now"]), "Capacity change decision");
  const context = await requireProgrammeContext(db, input, "programme.manage", { instanceId: input.instanceId });
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const changeId = requiredText(input.changeId, "Capacity change id", 200);
  const decision = enumValue(input.decision, "Capacity change decision", ["approved", "rejected"] as const);
  const now = validateNow(input.now);
  return await db.transaction(async (transaction) => {
    const instance = await transaction.queryOne<InstanceRow>("SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [context.workspaceId, instanceId]);
    if (!instance) throw new NeoProgrammeRuntimeError("not_found", "Programme instance not found.");
    if (instance.status === "archived" || instance.status === "closed") throw new NeoProgrammeRuntimeError("conflict", "Capacity changes cannot be decided on archived or closed programme instances.");
    const row = await transaction.queryOne<CapacityChangeRow>("SELECT * FROM neo_programme_capacity_changes WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 FOR UPDATE", [context.workspaceId, instanceId, changeId]);
    if (!row) throw new NeoProgrammeRuntimeError("not_found", "Capacity change not found.");
    const before = mapCapacityChangeRow(row);
    if (before.status === decision) return before;
    if (before.status !== "proposed") throw new NeoProgrammeRuntimeError("conflict", "Capacity change has already been decided.");
    if (decision === "approved") {
      const { compiled } = await loadVerifiedVersion(transaction, context.workspaceId, instance.version_id);
      assertConfiguredCapacityCeiling(compiled.definition.capacity, before.proposedMaxApplications);
      const occupied = await countOccupiedRegistrations(transaction, context.workspaceId, instanceId);
      if (occupied > before.proposedMaxApplications) throw new NeoProgrammeRuntimeError("conflict", "Capacity cannot be reduced below the currently occupied places.");
      await transaction.execute("UPDATE neo_programme_instances SET effective_max_applications = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4", [before.proposedMaxApplications, now, context.workspaceId, instanceId]);
      if (["open", "paused"].includes(instance.status) && occupied === before.proposedMaxApplications && occupied < instance.effective_max_applications) {
        await recordNeoScheduleEvent(transaction, scheduleScope(instance, compiled.definition), {
          type: "capacity_reached", transitionKey: changeId, now,
        });
      }
    }
    await transaction.execute(
      "UPDATE neo_programme_capacity_changes SET status = $1, decided_by_user_id = $2, decided_at = $3, updated_at = $3 WHERE workspace_id = $4 AND instance_id = $5 AND id = $6",
      [decision, context.actorUserId, now, context.workspaceId, instanceId, changeId],
    );
    const updated = mapCapacityChangeRow(await loadCapacityChangeRow(transaction, context.workspaceId, changeId));
    await insertNeoCoreAuditLog(transaction, context.workspaceId, {
      actor: { actorType: "user", actorId: context.actorUserId }, action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.capacityChangeDecided,
      entityType: "neo_programme_capacity_change", entityId: changeId, before: capacityChangeAuditSnapshot(before), after: capacityChangeAuditSnapshot(updated),
    });
    return updated;
  });
}

export function withProgrammePaymentCollectionLock<T>(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; submissionId: string;
}, action: () => Promise<T>): Promise<T> {
  return db.withAdvisoryLock(`neo-programme-payment-collection:${JSON.stringify([input.workspaceId, input.instanceId, input.submissionId])}`, action);
}

export async function recordProgrammePaymentEvent(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; submissionId: string; providerEventKey: string;
  status: NeoProgrammePaymentEventStatus; amountMinorUnits: number; currency: string; occurredAt?: string; now?: string;
}): Promise<{ event: NeoProgrammePaymentEventRecord; duplicate: boolean; submission: NeoProgrammeSubmissionRecord }> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "submissionId", "providerEventKey", "status", "amountMinorUnits", "currency", "occurredAt", "now"]), "Payment event recording");
  const context = await requireProgrammeContext(db, input, "payment.manage", { instanceId: input.instanceId });
  if (context.environment !== "test") {
    throw new NeoProgrammeRuntimeError("forbidden", "Programme payments require verified provider evidence.");
  }
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const submissionId = requiredText(input.submissionId, "Submission id", 200);
  const providerEventKey = requiredText(input.providerEventKey, "Provider event key", 200);
  const status = enumValue(input.status, "Payment event status", ["verified", "failed"] as const);
  const amountMinorUnits = integerValue(input.amountMinorUnits, "Payment amount", 1, 1_000_000_000_000);
  const currency = requiredText(input.currency, "Currency", 3);
  if (!/^[A-Z]{3}$/.test(currency)) throw new NeoProgrammeRuntimeError("invalid_input", "Currency must be three uppercase letters.");
  const occurredAt = validateNowValue(input.occurredAt ?? input.now ?? new Date().toISOString(), "Occurred timestamp");
  const now = validateNow(input.now);
  const id = randomUUID();
  return await withProgrammePaymentCollectionLock(db, { workspaceId: context.workspaceId, instanceId, submissionId }, () => db.transaction(async (transaction) => {
    const instance = await transaction.queryOne<InstanceRow>(
      "SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [context.workspaceId, instanceId],
    );
    if (!instance) throw new NeoProgrammeRuntimeError("not_found", "Programme instance not found.");
    // Serialize deliveries of the same provider event so a concurrent duplicate sees the first row
    // and returns duplicate:true instead of surfacing a raw unique violation.
    await transaction.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`neo-programme-payment:${context.workspaceId}:${providerEventKey}`]);
    const existing = await transaction.queryOne<PaymentEventRow>("SELECT * FROM neo_programme_payment_events WHERE workspace_id = $1 AND provider_event_key = $2", [context.workspaceId, providerEventKey]);
    if (existing) {
      if (existing.instance_id !== instanceId || existing.submission_id !== submissionId || existing.status !== status || existing.amount_minor_units !== amountMinorUnits || existing.currency !== currency) {
        throw new NeoProgrammeRuntimeError("payment_mismatch", "Duplicate provider event key does not match the recorded payment evidence.");
      }
      // Reconcile the duplicate delivery against the same single derivation so a payment that raced
      // a withdraw/reject transition converges to the same final payment status.
      const submission = await transaction.queryOne<SubmissionRow>(
        "SELECT * FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 FOR UPDATE",
        [context.workspaceId, instanceId, submissionId],
      );
      if (!submission) throw new NeoProgrammeRuntimeError("not_found", "Submission not found.");
      const requiredTotal = resolveRequiredTotalMinorUnits((await loadVerifiedVersion(transaction, context.workspaceId, instance.version_id)).compiled.definition);
      const reconciled = await reconcileSubmissionPaymentStatus(transaction, context.workspaceId, submission, requiredTotal, now);
      return { event: mapPaymentEventRow(existing), duplicate: true, submission: reconciled };
    }
    const row = await transaction.queryOne<SubmissionRow>("SELECT * FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 FOR UPDATE", [context.workspaceId, instanceId, submissionId]);
    if (!row) throw new NeoProgrammeRuntimeError("not_found", "Submission not found.");
    if (row.kind !== "application") throw new NeoProgrammeRuntimeError("payment_mismatch", "Only application submissions accept programme payments.");
    if (status === "verified" && await transaction.queryOne(
      `SELECT 1 FROM neo_programme_payment_receipts WHERE workspace_id = $1 AND instance_id = $2 AND submission_id = $3
       AND disposition = 'allocated' LIMIT 1`, [context.workspaceId, instanceId, submissionId],
    )) {
      throw new NeoProgrammeRuntimeError("payment_mismatch", "Provider-backed payments require verified provider evidence.");
    }
    const definition = (await loadVerifiedVersion(transaction, context.workspaceId, instance.version_id)).compiled.definition;
    if (currency !== definition.payments.currency) throw new NeoProgrammeRuntimeError("payment_mismatch", "Payment currency does not match the application definition.");
    await transaction.execute(
      `INSERT INTO neo_programme_payment_events (
        id, workspace_id, instance_id, submission_id, provider_event_key, status, amount_minor_units, currency, occurred_at, recorded_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [id, context.workspaceId, instanceId, submissionId, providerEventKey, status, amountMinorUnits, currency, occurredAt, now],
    );
    if (status === "verified") await cancelUnsettledProgrammePayments(transaction, context.workspaceId, instanceId, submissionId);
    const updated = await reconcileAndScheduleProgrammePayment(transaction, instance, row, definition, id, now);
    const event = mapPaymentEventRow(await loadPaymentEventRow(transaction, context.workspaceId, id));
    await insertNeoCoreAuditLog(transaction, context.workspaceId, {
      actor: { actorType: "user", actorId: context.actorUserId }, action: NEO_PROGRAMME_LIFECYCLE_ACTIONS.paymentEventRecorded,
      entityType: "neo_programme_payment_event", entityId: id, before: null,
      after: { instanceId, submissionId, providerEventKey, status, amountMinorUnits, currency, paymentStatus: updated.paymentStatus },
    });
    return { event, duplicate: false, submission: updated };
  }));
}

async function cancelUnsettledProgrammePayments(db: AppDatabase, workspaceId: string, instanceId: string, submissionId?: string) {
  await db.execute(
    `UPDATE neo_programme_payment_intents SET status = 'cancelled', checkout_url = NULL
     WHERE workspace_id = $1 AND instance_id = $2 AND ($3::text IS NULL OR submission_id = $3)
       AND status IN ('reserved', 'initializing', 'pending', 'review')`, [workspaceId, instanceId, submissionId ?? null],
  );
}

async function requireProgrammeContext(
  db: AppDatabase, { actorUserId, workspaceId }: { actorUserId: string; workspaceId: string },
  permission: NeoProgrammePermission, target: Parameters<typeof resolveNeoProgrammeTenantContext>[2],
) {
  try {
    return await resolveNeoProgrammeTenantContext(db, { actorUserId, workspaceId, permission }, target);
  } catch (error) {
    if (error instanceof NeoTenantIsolationError) throw new NeoProgrammeRuntimeError(error.code, error.message);
    throw error;
  }
}

async function requireTenantContext(db: AppDatabase, actorUserId: string, workspaceId: string, permission: NeoProgrammePermission, scope?: { type: "application"; ref: string }) {
  try {
    return await resolveNeoCoreTenantContext(db, { actorUserId, workspaceId, permission, ...(scope ? { scope } : {}) });
  } catch (error) {
    if (error instanceof NeoTenantIsolationError) throw new NeoProgrammeRuntimeError(error.code, error.message);
    throw error;
  }
}

// Loads a version definition under the caller's already-resolved operation context: workspace-scoped
// and integrity-verified, but without re-checking `workspace.read` (which `replayNeoApplicationDefinitionVersion`
// would do), so a role holding only the operation's own permission is never denied as an integrity error.
async function loadVerifiedVersion(db: AppDatabase, workspaceId: string, versionId: string): Promise<Awaited<ReturnType<typeof loadNeoApplicationDefinitionVersion>>> {
  try {
    return await loadNeoApplicationDefinitionVersion(db, { workspaceId, versionId });
  } catch (error) {
    if (error instanceof NeoApplicationLifecycleError) throw new NeoProgrammeRuntimeError(error.code === "not_found" ? "not_found" : "integrity_error", error.message);
    throw error;
  }
}

async function loadInstanceRow(db: AppDatabase, workspaceId: string, instanceId: string): Promise<InstanceRow> {
  const row = await db.queryOne<InstanceRow>("SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2", [workspaceId, instanceId]);
  if (!row) throw new NeoProgrammeRuntimeError("not_found", "Programme instance not found.");
  return row;
}
async function loadSubmissionRow(db: AppDatabase, workspaceId: string, submissionId: string): Promise<SubmissionRow> {
  const row = await db.queryOne<SubmissionRow>("SELECT * FROM neo_programme_submissions WHERE workspace_id = $1 AND id = $2", [workspaceId, submissionId]);
  if (!row) throw new NeoProgrammeRuntimeError("not_found", "Submission not found.");
  return row;
}
async function loadCapacityChangeRow(db: AppDatabase, workspaceId: string, changeId: string): Promise<CapacityChangeRow> {
  const row = await db.queryOne<CapacityChangeRow>("SELECT * FROM neo_programme_capacity_changes WHERE workspace_id = $1 AND id = $2", [workspaceId, changeId]);
  if (!row) throw new NeoProgrammeRuntimeError("not_found", "Capacity change not found.");
  return row;
}
async function loadPaymentEventRow(db: AppDatabase, workspaceId: string, eventId: string): Promise<PaymentEventRow> {
  const row = await db.queryOne<PaymentEventRow>("SELECT * FROM neo_programme_payment_events WHERE workspace_id = $1 AND id = $2", [workspaceId, eventId]);
  if (!row) throw new NeoProgrammeRuntimeError("not_found", "Payment event not found.");
  return row;
}

type PaymentEvidence = { cumulativeVerifiedMinorUnits: number; hasFailedEvent: boolean };

// The required payment for an application is derived from the stored definition's payment rules,
// never from engine constants. Money stays integer minor units. A submission has a single payment
// obligation equal to the sum of all payment-rule amounts (for a one-rule definition this is that
// rule's amount; an instalments rule already carries the summed total in `amountMinorUnits`).
function resolveRequiredTotalMinorUnits(definition: NeoApplicationDefinition): number {
  return definition.payments.rules.reduce((sum, rule) => sum + rule.amountMinorUnits, 0);
}

// Single source of truth for payment status. It is derived deterministically from the submission
// status plus the stored provider evidence, so payment-then-withdraw and withdraw-then-payment
// converge to the same final state. Documented rules:
//   - withdrawn/rejected submissions with any verified amount are `refund_required` (money was
//     captured for a place that is no longer active), otherwise they keep failed/not_recorded.
//   - otherwise, cumulative verified amount >= required total is `verified`.
//   - cumulative verified amount > 0 below the total is `partially_paid`.
//   - overpayment (cumulative > total) is still `verified`: the obligation is met and the excess is
//     retained as evidence only; no automatic refund or credit is created.
//   - with no verified amount, a failed event leaves `failed`; otherwise `not_recorded`.
// Amounts are always concrete integer minor units (validated on input), so no amount is ever
// "unknown"; the only non-deterministic inputs (delivery order/duplication) are resolved here.
function derivePaymentStatus(
  submissionStatus: NeoProgrammeSubmissionStatus,
  requiredTotalMinorUnits: number,
  evidence: PaymentEvidence,
): NeoProgrammePaymentStatus {
  if (submissionStatus === "withdrawn" || submissionStatus === "rejected") {
    return evidence.cumulativeVerifiedMinorUnits > 0
      ? "refund_required"
      : evidence.hasFailedEvent ? "failed" : "not_recorded";
  }
  if (evidence.cumulativeVerifiedMinorUnits >= requiredTotalMinorUnits) return "verified";
  if (evidence.cumulativeVerifiedMinorUnits > 0) return "partially_paid";
  if (evidence.hasFailedEvent) return "failed";
  return "not_recorded";
}

async function loadPaymentEvidence(db: AppDatabase, workspaceId: string, submissionId: string): Promise<PaymentEvidence> {
  const row = await db.queryOne<{ cumulative: number; failed: number }>(
    `SELECT COALESCE(SUM(CASE status WHEN 'verified' THEN amount_minor_units WHEN 'refunded' THEN -amount_minor_units ELSE 0 END), 0)::bigint AS cumulative,
            COUNT(*) FILTER (WHERE status = 'failed') AS failed
     FROM neo_programme_payment_events WHERE workspace_id = $1 AND submission_id = $2`,
    [workspaceId, submissionId],
  );
  return { cumulativeVerifiedMinorUnits: row?.cumulative ?? 0, hasFailedEvent: (row?.failed ?? 0) > 0 };
}

export async function reconcileNeoProgrammePaymentEvidence(db: AppDatabase, input: {
  workspaceId: string; instanceId: string; submissionId: string; evidenceEventId: string; now: string;
}): Promise<NeoProgrammeSubmissionRecord> {
  return await db.transaction(async (tx) => {
    const instance = await tx.queryOne<InstanceRow>(
      "SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [input.workspaceId, input.instanceId],
    );
    const submission = await tx.queryOne<SubmissionRow>(
      "SELECT * FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 FOR UPDATE",
      [input.workspaceId, input.instanceId, input.submissionId],
    );
    if (!instance || !submission) throw new NeoProgrammeRuntimeError("not_found", "Submission not found.");
    const { compiled } = await loadVerifiedVersion(tx, input.workspaceId, instance.version_id);
    return await reconcileAndScheduleProgrammePayment(tx, instance, submission, compiled.definition, input.evidenceEventId, input.now);
  });
}

async function reconcileAndScheduleProgrammePayment(
  db: AppDatabase, instance: InstanceRow, submission: SubmissionRow, definition: NeoApplicationDefinition, evidenceEventId: string, now: string,
) {
  const updated = await reconcileSubmissionPaymentStatus(db, instance.workspace_id, submission, resolveRequiredTotalMinorUnits(definition), now);
  if ((instance.status === "open" || instance.status === "paused") && submission.payment_status !== "verified" && updated.paymentStatus === "verified") {
    await recordNeoScheduleEvent(db, scheduleScope(instance, definition), {
      type: "payment_verified", submissionId: submission.id, transitionKey: evidenceEventId, now,
    });
  }
  return updated;
}

// Reconciles a submission's stored payment_status from its evidence + status, inside the caller's
// locked transaction, and returns the current record. Used by both the payment path and the
// withdraw/reject transition so the two cannot disagree.
async function reconcileSubmissionPaymentStatus(
  db: AppDatabase,
  workspaceId: string,
  submission: SubmissionRow,
  requiredTotalMinorUnits: number,
  now: string,
): Promise<NeoProgrammeSubmissionRecord> {
  const evidence = await loadPaymentEvidence(db, workspaceId, submission.id);
  const next = derivePaymentStatus(submission.status, requiredTotalMinorUnits, evidence);
  if (next === submission.payment_status) return mapSubmissionRow(submission);
  await db.execute(
    "UPDATE neo_programme_submissions SET payment_status = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4",
    [next, now, workspaceId, submission.id],
  );
  return mapSubmissionRow(await loadSubmissionRow(db, workspaceId, submission.id));
}

function mapInstanceRow(row: InstanceRow): NeoProgrammeInstanceRecord {
  return {
    id: row.id, workspaceId: row.workspace_id, definitionId: row.definition_id, versionId: row.version_id, key: row.key, name: row.name,
    status: row.status, effectiveMaxApplications: row.effective_max_applications, timeZone: row.time_zone,
    ...(row.opened_at ? { openedAt: row.opened_at } : {}), ...(row.closes_at ? { closesAt: row.closes_at } : {}),
    ...(row.closed_at ? { closedAt: row.closed_at } : {}), ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
    createdByUserId: row.created_by_user_id, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapSubmissionRow(row: SubmissionRow): NeoProgrammeSubmissionRecord {
  return {
    id: row.id, workspaceId: row.workspace_id, instanceId: row.instance_id, kind: row.kind,
    ...(row.parent_submission_id ? { parentSubmissionId: row.parent_submission_id } : {}),
    recordKey: row.record_key, ...(row.participant_index !== null ? { participantIndex: row.participant_index } : {}),
    answers: parseAnswers(row.answers_json), status: row.status, paymentStatus: row.payment_status,
    ...(row.submitted_at ? { submittedAt: row.submitted_at } : {}), ...(row.decided_at ? { decidedAt: row.decided_at } : {}),
    ...(row.withdrawn_at ? { withdrawnAt: row.withdrawn_at } : {}), createdByUserId: row.created_by_user_id,
    ...(row.created_by_actor_type === "public_token" ? { createdByActorType: row.created_by_actor_type } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapCapacityChangeRow(row: CapacityChangeRow): NeoProgrammeCapacityChangeRecord {
  return {
    id: row.id, workspaceId: row.workspace_id, instanceId: row.instance_id, proposedMaxApplications: row.proposed_max_applications,
    status: row.status, proposedByUserId: row.proposed_by_user_id,
    ...(row.decided_by_user_id ? { decidedByUserId: row.decided_by_user_id } : {}),
    ...(row.decided_at ? { decidedAt: row.decided_at } : {}), createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapPaymentEventRow(row: PaymentEventRow): NeoProgrammePaymentEventRecord {
  return {
    id: row.id, workspaceId: row.workspace_id, instanceId: row.instance_id, submissionId: row.submission_id,
    providerEventKey: row.provider_event_key, status: row.status, amountMinorUnits: row.amount_minor_units,
    currency: row.currency, occurredAt: row.occurred_at, recordedAt: row.recorded_at,
  };
}

function instanceAuditSnapshot(record: NeoProgrammeInstanceRecord): Record<string, unknown> {
  return { id: record.id, workspaceId: record.workspaceId, key: record.key, name: record.name, status: record.status, definitionId: record.definitionId, versionId: record.versionId, effectiveMaxApplications: record.effectiveMaxApplications };
}
function submissionAuditSnapshot(record: NeoProgrammeSubmissionRecord): Record<string, unknown> {
  return { id: record.id, workspaceId: record.workspaceId, instanceId: record.instanceId, kind: record.kind, parentSubmissionId: record.parentSubmissionId ?? null, recordKey: record.recordKey, participantIndex: record.participantIndex ?? null, status: record.status, paymentStatus: record.paymentStatus };
}
function capacityChangeAuditSnapshot(record: NeoProgrammeCapacityChangeRecord): Record<string, unknown> {
  return { id: record.id, workspaceId: record.workspaceId, instanceId: record.instanceId, proposedMaxApplications: record.proposedMaxApplications, status: record.status };
}

function validateAnswers(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new NeoProgrammeRuntimeError("invalid_input", "Submission answers must be an object.");
  try {
    JSON.stringify(value);
  } catch {
    throw new NeoProgrammeRuntimeError("invalid_input", "Submission answers must be JSON serializable.");
  }
  return value as Record<string, unknown>;
}
function parseAnswers(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
function assertKnownKeys(input: object, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new NeoProgrammeRuntimeError("invalid_input", `${label} cannot set unknown field: ${key}.`);
}
function requiredText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new NeoProgrammeRuntimeError("invalid_input", `${label} is required.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) throw new NeoProgrammeRuntimeError("invalid_input", `${label} must be 1-${maxLength} printable characters.`);
  return trimmed;
}
function requiredKey(value: unknown, label: string): string {
  const text = requiredText(value, label, 64);
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(text)) throw new NeoProgrammeRuntimeError("invalid_input", `${label} must be a lowercase key.`);
  return text;
}
function integerValue(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new NeoProgrammeRuntimeError("invalid_input", `${label} must be an integer.`);
  if (value < min || value > max) throw new NeoProgrammeRuntimeError("invalid_input", `${label} must be between ${min} and ${max}.`);
  return value;
}
function enumValue<T extends string>(value: unknown, label: string, values: readonly T[]): T {
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) throw new NeoProgrammeRuntimeError("invalid_input", `${label} is invalid.`);
  return value as T;
}
function validateNow(value: unknown): string {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new NeoProgrammeRuntimeError("invalid_input", "Timestamp must be an ISO date string.");
  return new Date(value).toISOString();
}
function validateProgrammeTimeZone(value: unknown): string {
  if (value === undefined) return "UTC";
  if (typeof value !== "string" || value.length > 100 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) {
    throw new NeoProgrammeRuntimeError("invalid_input", "Supply a valid IANA programme timezone.");
  }
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    throw new NeoProgrammeRuntimeError("invalid_input", "Supply a valid IANA programme timezone.");
  }
}

function validateProgrammeDeadline(value: unknown, timeZone: string): string {
  const parsed = parseProgrammeIsoInstant(value);
  if (typeof value !== "string" || parsed.error === "format") {
    throw new NeoProgrammeRuntimeError("invalid_input", "Close timestamp must include UTC or an explicit timezone offset.");
  }
  if (parsed.error === "date") {
    throw new NeoProgrammeRuntimeError("invalid_input", "Close timestamp must use a valid calendar date.");
  }
  if (parsed.error === "time") throw new NeoProgrammeRuntimeError("invalid_input", "Close timestamp must be an ISO date string.");
  const instant = new Date(parsed.timestamp).toISOString();
  if (value.endsWith("Z")) return instant;
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone, calendar: "iso8601", numberingSystem: "latn", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const parts = Object.fromEntries(format.formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
  const local = `${parts.year?.padStart(4, "0")}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
  if (local !== value.slice(0, 19)) {
    throw new NeoProgrammeRuntimeError("invalid_input", "Close timestamp does not match the programme timezone at that local time.");
  }
  return instant;
}
function validateNowValue(value: unknown, label: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new NeoProgrammeRuntimeError("invalid_input", `${label} must be an ISO date string.`);
  return new Date(value).toISOString();
}
function isUniqueViolation(error: unknown): boolean {
  const typed = error as { code?: string; message?: string };
  return typed?.code === "23505" || /unique constraint|unique violation/i.test(typed?.message ?? "");
}

function assertRegistrationWindowOpen(instance: InstanceRow, now: string): void {
  const nowMs = Date.parse(now);
  if (instance.opened_at && nowMs < Date.parse(instance.opened_at)) {
    throw new NeoProgrammeRuntimeError("instance_closed", "Programme registration has not opened yet.");
  }
  if (instance.closes_at && nowMs >= Date.parse(instance.closes_at)) {
    throw new NeoProgrammeRuntimeError("instance_closed", "Programme registration has closed.");
  }
}
