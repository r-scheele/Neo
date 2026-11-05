import type { AppDatabase } from "./db";
import { type AuditActorType, createAuditStamp, createSortableId } from "./domain";

export type AuditActor = {
  actorType: AuditActorType;
  actorId: string;
  ipAddress?: string;
};

type AuditLogInput = {
  actor: AuditActor;
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  after: unknown;
};

export async function insertAuditLogAsync(db: AppDatabase, input: AuditLogInput): Promise<void> {
  const stamp = createAuditStamp(input.actor.actorType, input.actor.actorId);

  await db.execute(
    `INSERT INTO audit_logs (
      id, actor_type, actor_id, action, entity_type, entity_id, before_snapshot, after_snapshot, ip_address, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      createSortableId(new Date(stamp.createdAt)),
      stamp.actorType,
      stamp.actorId,
      input.action,
      input.entityType,
      input.entityId,
      input.before === null ? null : JSON.stringify(input.before),
      input.after === null ? null : JSON.stringify(input.after),
      optional(input.actor.ipAddress),
      stamp.createdAt,
    ],
  );
}

export async function auditLogsForEntity(db: AppDatabase, entityType: string, entityId: string): Promise<Array<{
    id: string;
    actor_type: string;
    actor_id: string;
    action: string;
    entity_type: string;
    entity_id: string;
    before_snapshot: string | null;
    after_snapshot: string | null;
    ip_address: string | null;
    created_at: string;
  }>> {
  return await db.query(
    "SELECT * FROM audit_logs WHERE entity_type = $1 AND entity_id = $2 ORDER BY created_at ASC, id ASC",
    [entityType, entityId],
  );
}

function optional(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}
