import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { insertAuditLogAsync } from "../../shared/audit";
import { cutHeldNumbersFromStaffText } from "../homes-privacy";

import type { StaffActor } from "./types";

export type StaffActionEventInput = {
  tenantId: string;
  actorUserId: string;
  actorRole: string;
  actionType: string;
  subjectType: string;
  subjectId: string;
  reason: string;
  outcome: string;
  sourceEventId: string;
  traceId: string;
  metadata?: Record<string, unknown>;
  now?: string;
};

/**
 * Staff actions are recorded in an append-only table. The migration installs a
 * trigger that rejects any update or delete, so the actor, reason, time and
 * outcome of a consequential action cannot be rewritten.
 */
export async function recordStaffActionEvent(db: AppDatabase, input: StaffActionEventInput): Promise<void> {
  // History is append-only: every number an active erasure hold in the tenant keeps is cut out
  // before the reason is written, whatever the subject (ENG-PLAN-0088 88C).
  const reason = (await cutHeldNumbersFromStaffText(db, input.tenantId, input.reason)).trim();
  const outcome = input.outcome.trim();
  if (!reason || !outcome) throw new Error("Homes staff actions require a reason and an outcome.");
  const now = input.now ?? new Date().toISOString();
  await db.execute(
    `INSERT INTO homes_staff_action_events (
       id, tenant_id, actor_user_id, actor_role, action_type, subject_type, subject_id,
       reason, outcome, source_event_id, trace_id, metadata_json, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (tenant_id, subject_type, subject_id, action_type, source_event_id) DO NOTHING`,
    [
      randomUUID(), input.tenantId, input.actorUserId, input.actorRole, input.actionType, input.subjectType, input.subjectId,
      reason, outcome, input.sourceEventId, input.traceId, JSON.stringify(input.metadata ?? {}), now,
    ],
  );
}

/**
 * The shared platform audit log carries the same consequential action for
 * cross-domain readers that do not know the Homes tables.
 */
export async function recordPlatformAudit(db: AppDatabase, actor: StaffActor, input: {
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  after: unknown;
}): Promise<void> {
  await insertAuditLogAsync(db, {
    actor: { actorType: "admin", actorId: actor.userId },
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    before: input.before,
    after: input.after,
  });
}

