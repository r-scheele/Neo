import { createHash } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import {
  DeferredCommandError, enqueueOutboxCommand, NEO_SCHEDULED_COMMAND, type OutboxCommand, type ScheduledOutboxHandler,
} from "../shared/durable-queue";
import type { NeoApplicationDefinition, NeoScheduledActionDefinition } from "./application-definition";
import { loadNeoApplicationDefinitionVersion } from "./application-lifecycle";
import { hasUnlinkedPaymentEvidence, netPaymentForSlot, readPaymentSlotBalances } from "./programme-payment-balances";
import { scheduledActionProblem } from "./scheduled-action-rules";
import { recordNeoWorkspaceAuditEvent } from "./workspace-audit";
import { meterNeoSandboxOperation } from "./workspace-billing";

const SCHEDULED_DOMAIN = "neo_core";
const SCHEDULED_CONTRACT = "neo-scheduled-action-v1";
const SCHEDULED_SUBJECT = "neo_scheduled_action";
const DAY_MS = 86_400_000;
const HANDOFF_WINDOW_MS = 60_000;
const HANDOFFS_PER_WINDOW = 60;
const HANDOFF_MAX_AGE_MS = 7 * DAY_MS;
const OCCUPYING_STATUSES = ["submitted", "under_review", "changes_requested", "approved"];

type ScheduleProgramme = {
  workspaceId: string;
  instanceId: string;
  versionId: string;
  timeZone: string;
  definition: NeoApplicationDefinition;
};

type ScheduleEvent =
  | { type: "deadline_changed"; closesAt: string; revision: number; now: string }
  | { type: "submission_transition"; submissionId: string; status: string; firstSubmission: boolean; now: string }
  | { type: "payment_verified"; submissionId: string; transitionKey: string; now: string }
  | { type: "capacity_reached"; transitionKey: string; now: string };

type Occurrence = {
  submissionId?: string;
  anchorAt: string;
  dueAt: string;
  discriminator?: string;
  instalmentKey?: string;
};

export async function recordNeoScheduleEvent(db: AppDatabase, scope: ScheduleProgramme, event: ScheduleEvent): Promise<void> {
  for (const rule of scope.definition.scheduledActions) {
    if (!matchesEvent(scope.definition, rule, event) || scheduledActionProblem(scope.definition, rule)) continue;
    for (const occurrence of matchingOccurrences(scope.definition, rule, event)) {
      if (event.type === "payment_verified") {
        // Repeat a handoff only if every linked message was suppressed before delivery.
        const history = await db.queryOne<{ count: number; hasHandoffOrPending: boolean }>(
          `SELECT COUNT(*) AS count,
             COALESCE(BOOL_OR(command.status IN ('pending','retry','processing')
               OR (schedule.handed_off_at IS NOT NULL AND message.status IS DISTINCT FROM 'suppressed')), FALSE) AS "hasHandoffOrPending"
           FROM neo_scheduled_actions schedule
           JOIN outbox_commands command ON command.id = schedule.outbox_id AND command.tenant_id = schedule.workspace_id
           LEFT JOIN neo_application_messages message ON message.workspace_id = schedule.workspace_id
             AND message.instance_id = schedule.instance_id AND message.submission_id = schedule.submission_id
             AND message.source_kind = 'schedule' AND message.source_id = schedule.id
           WHERE schedule.workspace_id = $1 AND schedule.instance_id = $2 AND schedule.version_id = $3
             AND schedule.submission_id = $4 AND schedule.rule_key = $5`,
          [scope.workspaceId, scope.instanceId, scope.versionId, event.submissionId, rule.key],
        );
        if (history?.hasHandoffOrPending) continue;
        if (history?.count) occurrence.discriminator = event.transitionKey;
      }
      await queueOccurrence(db, scope, rule, occurrence, event.now);
    }
  }
}

export async function auditUnsupportedNeoScheduleRules(db: AppDatabase, scope: ScheduleProgramme, now: string): Promise<void> {
  for (const rule of scope.definition.scheduledActions) {
    const reason = scheduledActionProblem(scope.definition, rule);
    if (!reason) continue;
    await recordNeoWorkspaceAuditEvent(db, {
      workspaceId: scope.workspaceId, actor: { type: "system" }, action: "neo.schedule.unsupported_rule",
      subjectType: "neo_programme_instance", subjectId: scope.instanceId, metadata: { ruleKey: rule.key, reason }, now,
    });
  }
}

function matchesEvent(definition: NeoApplicationDefinition, { trigger }: NeoScheduledActionDefinition, event: ScheduleEvent): boolean {
  if (event.type === "deadline_changed") return trigger.type === "before_deadline";
  if (event.type === "capacity_reached") return trigger.type === "on_capacity_reached";
  if (event.type === "payment_verified") return trigger.type === "on_payment_verified";
  if (trigger.type === "on_stage") {
    return definition.workflow.stages.some(({ key, kind }) => key === trigger.stageKey && kind === event.status);
  }
  return event.firstSubmission && (trigger.type === "after_submission" || trigger.type === "before_due_date");
}

function matchingOccurrences(definition: NeoApplicationDefinition, { trigger }: NeoScheduledActionDefinition, event: ScheduleEvent): Occurrence[] {
  switch (event.type) {
    case "deadline_changed":
      return [{ anchorAt: event.closesAt, dueAt: event.closesAt, discriminator: String(event.revision) }];
    case "submission_transition": {
      const days = trigger.offsetDays ?? 0;
      const subject = { submissionId: event.submissionId, anchorAt: event.now };
      if (trigger.type !== "before_due_date") return [{ ...subject, dueAt: offsetDays(event.now, days) }];
      return scheduledInstalments(definition, trigger.paymentRuleKey).flatMap((instalment) => instalment.dueOffsetDays === undefined ? [] : [{
        ...subject,
        dueAt: offsetDays(event.now, instalment.dueOffsetDays - days),
        instalmentKey: instalment.key,
      }]);
    }
    case "payment_verified":
      return [{ submissionId: event.submissionId, anchorAt: event.now, dueAt: event.now }];
    case "capacity_reached":
      return [{ anchorAt: event.now, dueAt: event.now, discriminator: event.transitionKey }];
  }
}

function offsetDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * DAY_MS).toISOString();
}

async function queueOccurrence(db: AppDatabase, scope: ScheduleProgramme, rule: NeoScheduledActionDefinition, item: Occurrence, now: string) {
  const key = createHash("sha256").update(JSON.stringify([
    scope.workspaceId, scope.instanceId, scope.versionId, rule.key, item.submissionId ?? null, item.instalmentKey ?? null, item.discriminator ?? null,
  ])).digest("hex");
  return await db.transaction(async (transaction) => {
    const queued = await enqueueOutboxCommand(transaction, {
      tenantId: scope.workspaceId, domain: SCHEDULED_DOMAIN, commandContractVersion: SCHEDULED_CONTRACT,
      commandType: NEO_SCHEDULED_COMMAND, aggregateType: SCHEDULED_SUBJECT, aggregateId: key, actionId: key,
      payload: { scheduledActionId: key }, idempotencyKey: `neo-scheduled:${key}`,
      orderingSequence: 0, provider: "internal", maxAttempts: 4, notBefore: item.dueAt, now,
    });
    if (queued.duplicate) return;
    await transaction.execute(
      `INSERT INTO neo_scheduled_actions
       (id, workspace_id, instance_id, version_id, submission_id, rule_key, anchor_at, due_at, instalment_key, outbox_id, time_zone)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [key, scope.workspaceId, scope.instanceId, scope.versionId, item.submissionId ?? null, rule.key,
        item.anchorAt, item.dueAt, item.instalmentKey ?? null, queued.command.id, scope.timeZone],
    );
    await recordNeoWorkspaceAuditEvent(transaction, {
      workspaceId: scope.workspaceId, actor: { type: "system" }, action: "neo.schedule.queued",
      subjectType: SCHEDULED_SUBJECT, subjectId: key,
      metadata: { instanceId: scope.instanceId, submissionId: item.submissionId ?? null, ruleKey: rule.key, dueAt: item.dueAt }, now,
    });
  });
}

type ScheduleIdentity = { workspaceId: string; instanceId: string };
type ScheduleCancellation = ScheduleIdentity & {
  submissionId?: string;
  ruleKeys?: string[];
  exceptId?: string;
  reason: "programme_closed" | "programme_archived" | "deadline_changed" | "submission_ended";
  now: string;
};

export async function cancelNeoScheduledActions(db: AppDatabase, scope: ScheduleCancellation): Promise<void> {
  const cancelled = await db.query<{ id: string }>(
    `UPDATE outbox_commands command SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
       updated_at = $6, completed_at = $6
     FROM neo_scheduled_actions schedule
     WHERE command.id = schedule.outbox_id AND command.tenant_id = schedule.workspace_id AND command.command_type = $7
       AND schedule.workspace_id = $1 AND schedule.instance_id = $2 AND ($3::text IS NULL OR schedule.submission_id = $3)
       AND ($4::text[] IS NULL OR schedule.rule_key = ANY($4)) AND ($5::text IS NULL OR schedule.id <> $5)
       AND command.status IN ('pending', 'retry', 'processing')
     RETURNING schedule.id`,
    [scope.workspaceId, scope.instanceId, scope.submissionId ?? null, scope.ruleKeys ?? null, scope.exceptId ?? null, scope.now, NEO_SCHEDULED_COMMAND],
  );
  for (const { id } of cancelled) {
    await recordNeoWorkspaceAuditEvent(db, {
      workspaceId: scope.workspaceId, actor: { type: "system" }, action: "neo.schedule.cancelled",
      subjectType: SCHEDULED_SUBJECT, subjectId: id,
      metadata: { instanceId: scope.instanceId, reason: scope.reason }, now: scope.now,
    });
  }
}

type ScheduleRow = {
  id: string; workspace_id: string; instance_id: string; version_id: string; submission_id: string | null;
  rule_key: string; anchor_at: string; due_at: string; instalment_key: string | null;
};
type InstanceFacts = { status: string; closes_at: string | null; effective_max_applications: number };
type SubmissionFacts = { status: string; payment_status: string; answers_json: string; form_key: string | null };
export type NeoScheduledMessageHandoff = ScheduleIdentity & {
  submissionId: string; actionId: string; versionId: string; capabilityKey: string; ruleKey: string; idempotencyKey: string; now: string;
};
type ScheduledHandlerDependencies = {
  closeProgramme: (db: AppDatabase, input: ScheduleIdentity & { actionId: string; command: OutboxCommand; now: string }) => Promise<boolean>;
  handoff?: (db: AppDatabase, input: NeoScheduledMessageHandoff, allowQueue: () => Promise<boolean>) => Promise<void | boolean>;
};

export function buildNeoScheduledOutboxHandler(dependencies: ScheduledHandlerDependencies): ScheduledOutboxHandler {
  return {
    async lockScope(db, command) {
      const action = await loadScheduledAction(db, command);
      if (action) {
        await db.queryOne(
          "SELECT id FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
          [action.workspace_id, action.instance_id],
        );
        if (action.submission_id) {
          await db.queryOne(
            "SELECT id FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2 AND id = $3 FOR UPDATE",
            [action.workspace_id, action.instance_id, action.submission_id],
          );
        }
        await db.queryOne("SELECT id FROM neo_workspaces WHERE id = $1 FOR SHARE", [action.workspace_id]);
      }
    },
    async execute(db, command, now) {
      const action = await loadScheduledAction(db, command);
      if (!action) throw new Error("Scheduled action is unavailable.");
      const result = await executeScheduledAction(db, command, action, now, dependencies);
      await auditScheduledExecution(db, action, command, now, result);
      return { outcome: result };
    },
    async recordFailure(db, command, now) {
      const action = await loadScheduledAction(db, command);
      if (action) await auditScheduledExecution(db, action, command, now, command.status === "retry" ? "retry_scheduled" : "failed");
    },
  };
}

async function loadScheduledAction(db: AppDatabase, command: OutboxCommand): Promise<ScheduleRow | undefined> {
  if (command.commandType !== NEO_SCHEDULED_COMMAND || command.domain !== SCHEDULED_DOMAIN || command.commandContractVersion !== SCHEDULED_CONTRACT
    || command.aggregateType !== SCHEDULED_SUBJECT || command.aggregateId !== command.actionId
    || command.idempotencyKey !== `neo-scheduled:${command.actionId}`
    || !command.payload || typeof command.payload !== "object" || !("scheduledActionId" in command.payload)
    || command.payload.scheduledActionId !== command.actionId) return undefined;
  return await db.queryOne<ScheduleRow>(
    "SELECT * FROM neo_scheduled_actions WHERE workspace_id = $1 AND id = $2 AND outbox_id = $3",
    [command.tenantId, command.actionId, command.id],
  );
}

async function executeScheduledAction(
  db: AppDatabase, command: OutboxCommand, action: ScheduleRow, now: string, dependencies: ScheduledHandlerDependencies,
): Promise<string> {
  if (action.due_at > now) throw new DeferredCommandError(action.due_at);
  const instance = await db.queryOne<InstanceFacts & { workspace_status: string }>(
    `SELECT i.status, i.closes_at, i.effective_max_applications, w.status AS workspace_status
     FROM neo_programme_instances i JOIN neo_workspaces w ON w.id = i.workspace_id
     WHERE i.workspace_id = $1 AND i.id = $2 AND i.version_id = $3`,
    [action.workspace_id, action.instance_id, action.version_id],
  );
  if (!instance || !["open", "paused"].includes(instance.status)) return "programme_inactive";
  if (instance.workspace_status !== "active") return "workspace_inactive";
  const { compiled } = await loadNeoApplicationDefinitionVersion(db, { workspaceId: action.workspace_id, versionId: action.version_id });
  const definition = compiled.definition;
  const rule = definition.scheduledActions.find(({ key }) => key === action.rule_key);
  if (!rule || scheduledActionProblem(definition, rule)) return "rule_unavailable";

  if (rule.action.type === "close_registration") {
    const matches = rule.trigger.type === "before_deadline"
      ? instance.closes_at === action.anchor_at && instance.closes_at <= now
      : await countOccupiedRegistrations(db, action.workspace_id, action.instance_id) >= instance.effective_max_applications;
    if (!matches) return "condition_false";
    const denial = await scheduledEntitlementDenial(db, action, now);
    if (denial) return denial;
    const closed = await dependencies.closeProgramme(db, {
      workspaceId: action.workspace_id, instanceId: action.instance_id, actionId: action.id, command, now,
    });
    return closed ? "registration_closed" : "programme_inactive";
  }
  if (instance.closes_at && instance.closes_at <= now) return "programme_inactive";
  if (instance.status === "paused") {
    const expiresAt = Date.parse(action.due_at) + HANDOFF_MAX_AGE_MS;
    if (Date.parse(now) >= expiresAt) return "delivery_window_elapsed";
    throw new DeferredCommandError(new Date(Math.min(Date.parse(now) + HANDOFF_WINDOW_MS, expiresAt)).toISOString());
  }
  if (!action.submission_id || !rule.action.capability) return "rule_unavailable";
  const submission = await loadScheduledSubmission(db, action);
  if (!submission) return "submission_unavailable";
  if (!notificationMatches(definition, rule, submission)) return "condition_false";
  if (rule.trigger.type === "before_due_date") {
    const blocked = await instalmentReminderBlock(db, definition, rule, action);
    if (blocked) return blocked;
  }

  const handoff = dependencies.handoff;
  if (!handoff) return "delivery_unavailable";
  if (Date.parse(now) - Date.parse(action.due_at) >= HANDOFF_MAX_AGE_MS) return "delivery_window_elapsed";
  await db.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`neo-schedule-handoff:${action.workspace_id}`]);
  const oldest = new Date(Date.parse(now) - HANDOFF_WINDOW_MS).toISOString();
  const rate = await db.queryOne<{ count: number; first: string | null }>(
    "SELECT COUNT(*) AS count, MIN(handed_off_at) AS first FROM neo_scheduled_actions WHERE workspace_id = $1 AND handed_off_at > $2",
    [action.workspace_id, oldest],
  );
  if (rate?.first && rate.count >= HANDOFFS_PER_WINDOW) {
    throw new DeferredCommandError(new Date(Date.parse(rate.first) + HANDOFF_WINDOW_MS).toISOString());
  }
  // Take the audit lock only after messaging locks its channels and finds an eligible recipient.
  let entitlement: Promise<string | undefined> | undefined;
  const handedOff = await handoff(db, {
    workspaceId: action.workspace_id, instanceId: action.instance_id, submissionId: action.submission_id,
    actionId: action.id, versionId: action.version_id, capabilityKey: rule.action.capability,
    ruleKey: rule.key, idempotencyKey: command.idempotencyKey, now,
  }, async () => {
    entitlement ??= scheduledEntitlementDenial(db, action, now);
    return !(await entitlement);
  });
  const denial = await entitlement;
  if (denial) return denial;
  if (handedOff === false) return "delivery_unavailable";
  await db.execute("UPDATE neo_scheduled_actions SET handed_off_at = $1 WHERE workspace_id = $2 AND id = $3", [now, action.workspace_id, action.id]);
  return "handed_off";
}

async function scheduledEntitlementDenial(db: AppDatabase, action: ScheduleRow, now: string) {
  const entitlement = await meterNeoSandboxOperation(db, {
    workspaceId: action.workspace_id, source: "scheduled_action",
    operationId: action.id, metric: "automation_runs", delta: 1,
  }, () => new Date(now));
  return entitlement?.allowed === false ? `billing_${entitlement.reason}` : undefined;
}

export async function isNeoScheduledMessageEligible(db: AppDatabase, input: ScheduleIdentity & {
  actionId: string; submissionId: string; now: string;
}) {
  const action = await db.queryOne<ScheduleRow>(
    `SELECT action.* FROM neo_scheduled_actions action
     JOIN neo_programme_instances instance ON instance.workspace_id = action.workspace_id
       AND instance.id = action.instance_id AND instance.version_id = action.version_id
     JOIN outbox_commands command ON command.id = action.outbox_id AND command.tenant_id = action.workspace_id
       AND command.command_type = $6 AND command.status = 'completed'
     WHERE action.workspace_id = $1 AND action.instance_id = $2 AND action.submission_id = $3 AND action.id = $4
       AND action.due_at <= $5 AND action.handed_off_at IS NOT NULL
       AND instance.status = 'open' AND (instance.closes_at IS NULL OR instance.closes_at > $5)`,
    [input.workspaceId, input.instanceId, input.submissionId, input.actionId, input.now, NEO_SCHEDULED_COMMAND],
  );
  if (!action || Date.parse(input.now) - Date.parse(action.due_at) >= HANDOFF_MAX_AGE_MS) return false;
  const { compiled: { definition } } = await loadNeoApplicationDefinitionVersion(db, { workspaceId: input.workspaceId, versionId: action.version_id });
  const rule = definition.scheduledActions.find(({ key }) => key === action.rule_key);
  if (!rule || rule.action.type === "close_registration" || scheduledActionProblem(definition, rule)) return false;
  const submission = await loadScheduledSubmission(db, action);
  return Boolean(submission && notificationMatches(definition, rule, submission)
    && (rule.trigger.type !== "before_due_date" || !await instalmentReminderBlock(db, definition, rule, action)));
}

function loadScheduledSubmission(db: AppDatabase, action: ScheduleRow) {
  return db.queryOne<SubmissionFacts>(
    `SELECT s.status, s.payment_status, s.answers_json, f.form_key FROM neo_programme_submissions s
     LEFT JOIN neo_form_drafts f ON f.workspace_id = s.workspace_id AND f.instance_id = s.instance_id AND f.submission_id = s.id
     WHERE s.workspace_id = $1 AND s.instance_id = $2 AND s.id = $3 AND s.kind = 'application'`,
    [action.workspace_id, action.instance_id, action.submission_id],
  );
}

function notificationMatches(definition: NeoApplicationDefinition, rule: NeoScheduledActionDefinition, submission: SubmissionFacts): boolean {
  if (rule.trigger.type === "on_stage") {
    const stage = definition.workflow.stages.find(({ key }) => key === rule.trigger.stageKey);
    if (stage?.kind !== submission.status) return false;
  } else if (!OCCUPYING_STATUSES.includes(submission.status)) return false;
  if (rule.trigger.type === "on_payment_verified" && submission.payment_status !== "verified") return false;
  if (!rule.guard) return true;
  const fieldKey = rule.guard.fieldKey;
  const answers: unknown = JSON.parse(submission.answers_json);
  const form = definition.forms.find(({ key }) => key === submission.form_key);
  const section = form?.sections.find(({ fields }) => fields.includes(fieldKey));
  if (!section?.repeatable) return !hasRecordedUploadReference(answers, fieldKey);
  const rows = ownProperty(ownProperty(answers, "$form_rows"), section.key);
  return !Array.isArray(rows) || rows.length < section.repeatable.min || rows.some((row) => !hasRecordedUploadReference(row, fieldKey));
}

function hasRecordedUploadReference(row: unknown, fieldKey: string): boolean {
  const reference = ownProperty(row, fieldKey);
  return typeof reference === "string" && reference.trim().length > 0;
}

function ownProperty(source: unknown, key: string): unknown {
  return source && typeof source === "object" && Object.hasOwn(source, key)
    ? (source as Record<string, unknown>)[key] : undefined;
}

async function instalmentReminderBlock(db: AppDatabase, definition: NeoApplicationDefinition, rule: NeoScheduledActionDefinition, action: ScheduleRow) {
  const ruleKey = rule.trigger.paymentRuleKey!;
  const instalment = scheduledInstalments(definition, ruleKey).find(({ key }) => key === action.instalment_key);
  if (!instalment) throw new Error("Scheduled instalment is unavailable.");
  const scope = [action.workspace_id, action.instance_id, action.submission_id!];
  if (await hasUnlinkedPaymentEvidence(db, scope)) return "payment_reconciliation_required";
  const balances = await readPaymentSlotBalances(db, scope);
  return netPaymentForSlot(balances, { ruleKey, instalmentKey: instalment.key }) >= instalment.amountMinorUnits ? "instalment_paid" : undefined;
}

function scheduledInstalments(definition: NeoApplicationDefinition, ruleKey: string | undefined) {
  const instalments = definition.payments.rules.find(({ key }) => key === ruleKey)?.instalments ?? [];
  return instalments.slice().sort((left, right) =>
    (left.dueOffsetDays ?? 0) - (right.dueOffsetDays ?? 0) || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

export async function countOccupiedRegistrations(db: AppDatabase, workspaceId: string, instanceId: string, exceptSubmissionId?: string): Promise<number> {
  const occupied = await db.queryOne<{ count: number }>(
    `SELECT COUNT(*) AS count FROM neo_programme_submissions WHERE workspace_id = $1 AND instance_id = $2
       AND kind = 'application' AND status = ANY($3::text[]) AND ($4::text IS NULL OR id <> $4)`,
    [workspaceId, instanceId, OCCUPYING_STATUSES, exceptSubmissionId ?? null],
  );
  return occupied?.count ?? 0;
}

async function auditScheduledExecution(db: AppDatabase, action: ScheduleRow, command: OutboxCommand, now: string, outcome: string) {
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId: action.workspace_id, actor: { type: "system" }, action: "neo.schedule.evaluated",
    subjectType: SCHEDULED_SUBJECT, subjectId: action.id,
    metadata: { instanceId: action.instance_id, ruleKey: action.rule_key, attempt: command.attempts, outcome }, now,
  });
}
