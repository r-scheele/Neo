import { randomUUID } from "node:crypto";

import type { AppDatabase } from "./db";
import { type AuditActorType, createAuditStamp } from "./domain";

export type AuditActor = {
  actorType: AuditActorType;
  actorId: string;
  ipAddress?: string;
};

export function insertAuditLog(
  db: AppDatabase,
  input: {
    actor: AuditActor;
    action: string;
    entityType: string;
    entityId: string;
    before: unknown;
    after: unknown;
  },
): void {
  const stamp = createAuditStamp(input.actor.actorType, input.actor.actorId);

  db.prepare(
    `INSERT INTO audit_logs (
      id, actor_type, actor_id, action, entity_type, entity_id, before_snapshot, after_snapshot, ip_address, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

export function auditLogsForEntity(db: AppDatabase, entityType: string, entityId: string) {
  return db
    .prepare("SELECT * FROM audit_logs WHERE entity_type = ? AND entity_id = ? ORDER BY rowid ASC")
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
