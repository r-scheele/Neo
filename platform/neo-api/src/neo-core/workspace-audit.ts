import { createHash } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { insertAuditLogAsync } from "../shared/audit";
import { createSortableId } from "../shared/domain";
import { NEO_APPLICATION_LIFECYCLE_ACTIONS } from "./application-lifecycle";
import { NEO_MEMBERSHIP_ACTIONS, NEO_WORKSPACE_PERMISSIONS, type NeoWorkspacePermission } from "./membership";
import {
  NeoTenantIsolationError,
  resolveNeoCoreTenantContext,
  type NeoTenantIsolationErrorCode,
} from "./tenant-isolation";

export const NEO_WORKSPACE_AUDIT_ACTOR_TYPES = ["user", "system", "public_token"] as const;
export type NeoWorkspaceAuditActorType = (typeof NEO_WORKSPACE_AUDIT_ACTOR_TYPES)[number];
export type NeoWorkspaceAuditActor = { type: NeoWorkspaceAuditActorType; userId?: string };
export type NeoWorkspaceAuditEvent = {
  id: string;
  workspaceId: string;
  sequenceNumber: number;
  actorType: NeoWorkspaceAuditActorType;
  actorUserId?: string;
  action: string;
  subjectType: string;
  subjectId: string;
  correlationId: string;
  metadata: Record<string, unknown>;
  previousDigest?: string;
  digestSha256: string;
  createdAt: string;
};
type AuditRow = {
  id: string; workspace_id: string; sequence_number: number; actor_type: NeoWorkspaceAuditActorType; actor_user_id: string | null;
  action: string; subject_type: string; subject_id: string; correlation_id: string; metadata_json: string;
  previous_digest: string | null; digest_sha256: string; created_at: string;
};
export type NeoWorkspaceAuditErrorCode = NeoTenantIsolationErrorCode | "invalid_payload";
export class NeoWorkspaceAuditError extends Error {
  constructor(public readonly code: NeoWorkspaceAuditErrorCode, message: string) {
    super(message);
    this.name = "NeoWorkspaceAuditError";
  }
}

const SENSITIVE_KEY = /(token|secret|password|authorization|cookie|credential|passcode|otp|nin|bvn|phone|email|address|city|region)/i;

export async function recordNeoWorkspaceAuditEvent(db: AppDatabase, input: {
  workspaceId: string; actor: NeoWorkspaceAuditActor; action: string; subjectType: string; subjectId: string;
  correlationId?: string; metadata?: Record<string, unknown>; now?: string;
}): Promise<NeoWorkspaceAuditEvent> {
  assertKnownKeys(input, new Set(["workspaceId", "actor", "action", "subjectType", "subjectId", "correlationId", "metadata", "now"]), "Workspace audit event");
  const workspaceId = requiredText(input.workspaceId, "Workspace id", 200);
  const actor = validateActor(input.actor);
  const action = requiredText(input.action, "Audit action", 120);
  const subjectType = requiredText(input.subjectType, "Audit subject type", 80);
  const subjectId = requiredText(input.subjectId, "Audit subject id", 200);
  const correlationId = input.correlationId === undefined ? createSortableId(new Date(input.now ?? Date.now())) : requiredText(input.correlationId, "Audit correlation id", 120);
  const now = validateNow(input.now);
  const metadata = sanitizeMetadata(input.metadata ?? {});
  const metadataJson = canonicalJson(metadata);
  if (metadataJson.length > 8192) throw new NeoWorkspaceAuditError("invalid_payload", "Audit metadata is too large.");
  return await db.transaction(async (transaction) => {
    const workspace = await transaction.queryOne<{ id: string }>("SELECT id FROM neo_workspaces WHERE id = $1", [workspaceId]);
    if (!workspace) throw new NeoWorkspaceAuditError("not_found", "Workspace not found.");
    await transaction.execute("SELECT pg_advisory_xact_lock(hashtext($1))", [`neo-workspace-audit:${workspaceId}`]);
    const previous = await transaction.queryOne<{ sequence_number: number; digest_sha256: string }>(
      "SELECT sequence_number, digest_sha256 FROM neo_workspace_audit_events WHERE workspace_id = $1 ORDER BY sequence_number DESC LIMIT 1",
      [workspaceId],
    );
    const sequenceNumber = (previous?.sequence_number ?? 0) + 1;
    const id = createSortableId(new Date(now));
    const previousDigest = previous?.digest_sha256 ?? undefined;
    const digestSha256 = computeAuditDigest({
      id, workspaceId, sequenceNumber, actorType: actor.type, ...(actor.userId ? { actorUserId: actor.userId } : {}),
      action, subjectType, subjectId, correlationId, metadata, ...(previousDigest ? { previousDigest } : {}), createdAt: now,
    });
    await transaction.execute(
      `INSERT INTO neo_workspace_audit_events (
        id, workspace_id, sequence_number, actor_type, actor_user_id, action, subject_type, subject_id, correlation_id,
        metadata_json, previous_digest, digest_sha256, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [id, workspaceId, sequenceNumber, actor.type, actor.userId ?? null, action, subjectType, subjectId, correlationId, metadataJson, previousDigest ?? null, digestSha256, now],
    );
    const row = await transaction.queryOne<AuditRow>("SELECT * FROM neo_workspace_audit_events WHERE id = $1", [id]);
    if (!row) throw new NeoWorkspaceAuditError("not_found", "Audit event not found.");
    return mapAuditRow(row);
  });
}


export async function insertNeoCoreAuditLog(db: AppDatabase, workspaceId: string, input: {
  actor: { actorType: "user"; actorId: string }; action: string; entityType: string; entityId: string;
  before: unknown; after: unknown;
}): Promise<void> {
  await insertAuditLogAsync(db, input);
  await recordNeoWorkspaceAuditEvent(db, {
    workspaceId,
    actor: { type: "user", userId: input.actor.actorId },
    action: input.action,
    subjectType: input.entityType,
    subjectId: input.entityId,
    correlationId: `${input.entityType}:${input.entityId}:${input.action}`,
    metadata: { before: input.before ?? null, after: input.after ?? null },
  });
}

export async function listNeoWorkspaceAuditEvents(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; limit?: number;
}): Promise<NeoWorkspaceAuditEvent[]> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "limit"]), "Workspace audit list");
  const context = await requireAuditReadContext(db, input.actorUserId, input.workspaceId);
  const limit = input.limit === undefined ? 50 : input.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new NeoWorkspaceAuditError("invalid_input", "Audit limit must be 1-100.");
  const rows = await db.query<AuditRow>(
    "SELECT * FROM neo_workspace_audit_events WHERE workspace_id = $1 ORDER BY sequence_number DESC LIMIT $2",
    [context.workspaceId, limit],
  );
  return rows.map(mapAuditRow);
}

export async function listNeoWorkspaceChangeHistory(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; before?: number;
}) {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "before"]), "Workspace change history");
  const context = await requireAuditReadContext(db, input.actorUserId, input.workspaceId);
  if (!context.authorization.owner) throw new NeoWorkspaceAuditError("forbidden", "Access denied.");
  if (input.before !== undefined && (!Number.isSafeInteger(input.before) || input.before < 1)) {
    throw new NeoWorkspaceAuditError("invalid_input", "Invalid history cursor.");
  }
  const actions = NEO_MEMBERSHIP_ACTIONS;
  const versionPublished = NEO_APPLICATION_LIFECYCLE_ACTIONS.versionPublished;
  const labels: Record<string, string> = {
    [actions.roleCreated]: "Role created",
    [actions.roleUpdated]: "Role updated",
    [actions.invitationCreated]: "Invitation created",
    [actions.invitationAccepted]: "Invitation accepted",
    [actions.invitationRevoked]: "Invitation revoked",
    [actions.memberAdded]: "Member added",
    [actions.memberRoleChanged]: "Member access changed",
    [actions.memberSuspended]: "Member suspended",
    [actions.memberReactivated]: "Member reactivated",
    [actions.memberRevoked]: "Member access revoked",
    [versionPublished]: "Application version published",
  };
  const rows = await db.query<Pick<AuditRow, "action" | "metadata_json" | "created_at" | "sequence_number">>(
    `SELECT action, metadata_json, created_at, sequence_number FROM neo_workspace_audit_events
     WHERE workspace_id = $1 AND action = ANY($2::text[])
       AND ($3::bigint IS NULL OR sequence_number < $3)
     ORDER BY sequence_number DESC LIMIT 51`,
    [context.workspaceId, Object.keys(labels), input.before ?? null],
  );
  return {
    entries: rows.slice(0, 50).map((row) => {
      const metadata = parseMetadata(row.metadata_json);
      const before = auditSnapshot(metadata.before);
      const after = auditSnapshot(metadata.after);
      const isVersion = row.action === versionPublished;
      const isRoleEdit = row.action === actions.roleCreated || row.action === actions.roleUpdated;
      const version = after?.versionNumber;
      const key = after?.key ?? after?.roleKey;
      const previousRole = before?.roleKey;
      const permissions = (snapshot: Record<string, unknown> | undefined) =>
        Array.isArray(snapshot?.permissions) ? snapshot.permissions.filter((value: unknown): value is NeoWorkspacePermission =>
          typeof value === "string" && NEO_WORKSPACE_PERMISSIONS.includes(value as NeoWorkspacePermission)) : undefined;
      return {
        sequence: row.sequence_number,
        date: row.created_at,
        label: labels[row.action]!,
        key: typeof key === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(key) ? key : undefined,
        previousRole: row.action === actions.memberRoleChanged && typeof previousRole === "string"
          && /^[a-z][a-z0-9_-]{0,63}$/.test(previousRole) ? previousRole : undefined,
        version: isVersion && typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : undefined,
        previousPermissions: isRoleEdit ? permissions(before) : undefined,
        permissions: isRoleEdit ? permissions(after) : undefined,
      };
    }),
    olderThan: rows.length > 50 ? rows[49]!.sequence_number : undefined,
  };
}

function auditSnapshot(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export async function verifyNeoWorkspaceAuditChain(db: AppDatabase, input: { actorUserId: string; workspaceId: string }): Promise<{ valid: boolean; count: number; brokenAt?: string; lastDigest?: string }> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId"]), "Workspace audit verification");
  const context = await requireAuditReadContext(db, input.actorUserId, input.workspaceId);
  const rows = await db.query<AuditRow>(
    "SELECT * FROM neo_workspace_audit_events WHERE workspace_id = $1 ORDER BY sequence_number ASC",
    [context.workspaceId],
  );
  if (rows.length === 0) return { valid: false, count: 0 };
  let previousDigest: string | undefined;
  let expectedSequence = 1;
  for (const row of rows) {
    if (row.sequence_number !== expectedSequence) return { valid: false, count: rows.length, brokenAt: row.id };
    if ((row.previous_digest ?? undefined) !== previousDigest) return { valid: false, count: rows.length, brokenAt: row.id };
    const metadata = parseMetadata(row.metadata_json);
    const expected = computeAuditDigest({
      id: row.id, workspaceId: row.workspace_id, sequenceNumber: row.sequence_number, actorType: row.actor_type,
      ...(row.actor_user_id ? { actorUserId: row.actor_user_id } : {}),
      action: row.action, subjectType: row.subject_type, subjectId: row.subject_id, correlationId: row.correlation_id,
      metadata, ...(row.previous_digest ? { previousDigest: row.previous_digest } : {}), createdAt: row.created_at,
    });
    if (expected !== row.digest_sha256) return { valid: false, count: rows.length, brokenAt: row.id };
    previousDigest = row.digest_sha256;
    expectedSequence += 1;
  }
  return { valid: true, count: rows.length, lastDigest: previousDigest };
}

async function requireAuditReadContext(db: AppDatabase, actorUserId: string, workspaceId: string) {
  try {
    return await resolveNeoCoreTenantContext(db, { actorUserId, workspaceId, permission: "workspace.view_audit" });
  } catch (error) {
    if (error instanceof NeoTenantIsolationError) throw new NeoWorkspaceAuditError(error.code, error.message);
    throw error;
  }
}

function validateActor(value: unknown): NeoWorkspaceAuditActor {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new NeoWorkspaceAuditError("invalid_input", "Audit actor is required.");
  assertKnownKeys(value, new Set(["type", "userId"]), "Audit actor");
  const actor = value as { type?: unknown; userId?: unknown };
  if (typeof actor.type !== "string" || !NEO_WORKSPACE_AUDIT_ACTOR_TYPES.includes(actor.type as NeoWorkspaceAuditActorType)) {
    throw new NeoWorkspaceAuditError("invalid_input", "Audit actor type is invalid.");
  }
  if (actor.type === "user") {
    return { type: "user", userId: requiredText(actor.userId, "Audit actor user id", 200) };
  }
  if (actor.userId !== undefined) throw new NeoWorkspaceAuditError("invalid_input", "Only user audit actors can carry a user id.");
  return { type: actor.type as NeoWorkspaceAuditActorType };
}

function sanitizeMetadata(value: unknown, depth = 0, seen = new WeakSet<object>()): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new NeoWorkspaceAuditError("invalid_payload", "Audit metadata must be a JSON object.");
  return sanitizeObject(value as Record<string, unknown>, depth, seen);
}

function sanitizeObject(value: Record<string, unknown>, depth: number, seen: WeakSet<object>): Record<string, unknown> {
  if (depth > 6) throw new NeoWorkspaceAuditError("invalid_payload", "Audit metadata nesting is too deep.");
  if (seen.has(value)) throw new NeoWorkspaceAuditError("invalid_payload", "Audit metadata contains a cycle.");
  seen.add(value);
  const keys = Object.keys(value);
  if (keys.length > 200) throw new NeoWorkspaceAuditError("invalid_payload", "Audit metadata has too many keys.");
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const child = value[key];
    if (SENSITIVE_KEY.test(key)) {
      result[key] = "[REDACTED]";
      continue;
    }
    result[key] = sanitizeValue(child, depth + 1, seen);
  }
  return result;
}

function sanitizeValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    if (value.length > 500 || /[\u0000-\u001f\u007f]/.test(value)) throw new NeoWorkspaceAuditError("invalid_payload", "Audit metadata string is invalid or too long.");
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 50) throw new NeoWorkspaceAuditError("invalid_payload", "Audit metadata array is too long.");
    return value.map((item) => sanitizeValue(item, depth, seen));
  }
  if (typeof value === "object") return sanitizeObject(value as Record<string, unknown>, depth, seen);
  throw new NeoWorkspaceAuditError("invalid_payload", "Audit metadata contains an unsupported value.");
}

function parseMetadata(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function computeAuditDigest(event: {
  id: string; workspaceId: string; sequenceNumber: number; actorType: NeoWorkspaceAuditActorType; actorUserId?: string;
  action: string; subjectType: string; subjectId: string; correlationId: string; metadata: Record<string, unknown>;
  previousDigest?: string; createdAt: string;
}): string {
  return createHash("sha256").update(canonicalJson({
    id: event.id,
    workspaceId: event.workspaceId,
    sequenceNumber: event.sequenceNumber,
    actorType: event.actorType,
    actorUserId: event.actorUserId ?? null,
    action: event.action,
    subjectType: event.subjectType,
    subjectId: event.subjectId,
    correlationId: event.correlationId,
    metadata: event.metadata,
    previousDigest: event.previousDigest ?? null,
    createdAt: event.createdAt,
  })).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
  }
  throw new NeoWorkspaceAuditError("invalid_payload", "Value is not JSON serializable.");
}

function mapAuditRow(row: AuditRow): NeoWorkspaceAuditEvent {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    sequenceNumber: row.sequence_number,
    actorType: row.actor_type,
    ...(row.actor_user_id ? { actorUserId: row.actor_user_id } : {}),
    action: row.action,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    correlationId: row.correlation_id,
    metadata: parseMetadata(row.metadata_json),
    ...(row.previous_digest ? { previousDigest: row.previous_digest } : {}),
    digestSha256: row.digest_sha256,
    createdAt: row.created_at,
  };
}

function assertKnownKeys(input: object, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new NeoWorkspaceAuditError("invalid_input", `${label} cannot set unknown field: ${key}.`);
  }
}

function requiredText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new NeoWorkspaceAuditError("invalid_input", `${label} is required.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) throw new NeoWorkspaceAuditError("invalid_input", `${label} must be 1-${maxLength} printable characters.`);
  return trimmed;
}

function validateNow(value: unknown): string {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new NeoWorkspaceAuditError("invalid_input", "Timestamp must be an ISO date string.");
  return new Date(value).toISOString();
}
