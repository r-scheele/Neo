import { randomUUID } from "node:crypto";

import type { AppDatabase } from "./db";
import { type AuditActorType, createAuditStamp } from "./domain";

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

export function insertAuditLog(
  db: AppDatabase,
  input: AuditLogInput,
): void {
  const stamp = createAuditStamp(input.actor.actorType, input.actor.actorId);

  db.prepare(
    `INSERT INTO audit_logs (
      id, actor_type, actor_id, action, entity_type, entity_id, before_snapshot, after_snapshot, ip_address, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
  ).run(
    randomUUID(),
    stamp.actorType,
    stamp.actorId,
    input.action,
    input.entityType,
    input.entityId,
    input.before === null ? null : JSON.stringify(input.before),
    input.after === null ? null : JSON.stringify(input.after),
    optional(input.actor.ipAddress),
    stamp.createdAt,
  );
}

export async function insertAuditLogAsync(db: AppDatabase, input: AuditLogInput): Promise<void> {
  const stamp = createAuditStamp(input.actor.actorType, input.actor.actorId);

  await db.execute(
    `INSERT INTO audit_logs (
      id, actor_type, actor_id, action, entity_type, entity_id, before_snapshot, after_snapshot, ip_address, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      randomUUID(),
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

export function auditLogsForEntity(db: AppDatabase, entityType: string, entityId: string) {
  return db
    .prepare("SELECT * FROM audit_logs WHERE entity_type = $1 AND entity_id = $2 ORDER BY rowid ASC")
    .all(entityType, entityId) as Array<{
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
  }>;
}

function optional(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}
