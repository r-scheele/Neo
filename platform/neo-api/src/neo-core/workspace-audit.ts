import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { insertAuditLogAsync } from "../shared/audit";
import { createSortableId } from "../shared/domain";
import { NEO_APPLICATION_LIFECYCLE_ACTIONS } from "./application-lifecycle";
import { NEO_MEMBERSHIP_ACTIONS, NEO_WORKSPACE_PERMISSIONS, type NeoWorkspaceMemberStatus, type NeoWorkspacePermission } from "./membership";
import { NEO_PUBLIC_ACCESS_ACTIONS, NEO_PUBLIC_ACCESS_CAPABILITIES, NEO_PUBLIC_ACCESS_SCOPE_TYPES } from "./public-access";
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
  const event = { workspaceId, actor, action, subjectType, subjectId, correlationId, metadata, metadataJson, now };
  const batch = auditBatch.getStore();
  if (batch?.open && batch.workspaceId === workspaceId) {
    batch.head ??= lockAuditChain(batch.db, workspaceId);
    const head = await batch.head;
    if (!batch.open) throw new NeoWorkspaceAuditError("invalid_input", "The audit batch has already been saved.");
    const row = nextAuditRow(head, event);
    batch.rows.push(row);
    return mapAuditRow(row);
  }
  return await db.transaction(async (transaction) => {
    const row = nextAuditRow(await lockAuditChain(transaction, workspaceId), event);
    await insertAuditRows(transaction, [row]);
    return mapAuditRow(row);
  });
}

type AuditChainHead = { sequenceNumber: number; digest?: string };
type AuditBatch = { db: AppDatabase; workspaceId: string; open: boolean; head?: Promise<AuditChainHead>; rows: AuditRow[] };
const auditBatch = new AsyncLocalStorage<AuditBatch>();

/**
 * Saves every audit event this workspace records during the action with one insert at the end of the action.
 * The first event locks the chain until the transaction ends, and each event takes its place in the chain when it is recorded.
 * So order, digests and lock order are those of separate inserts. The action must not read the events it records.
 * Every event recorded inside the action joins its transaction. Do not nest batches of two workspaces.
 */
export async function withNeoWorkspaceAuditBatch<T>(db: AppDatabase, workspaceId: string, action: (transaction: AppDatabase) => Promise<T>): Promise<T> {
  return await db.transaction(async (transaction) => {
    const outer = auditBatch.getStore();
    if (outer?.open && outer.workspaceId === workspaceId) return await action(transaction);
    const batch: AuditBatch = { db: transaction, workspaceId, open: true, rows: [] };
    const save = async () => {
      batch.open = false;
      if (batch.rows.length) await insertAuditRows(transaction, batch.rows);
    };
    const result = await auditBatch.run(batch, async () => await action(transaction)).catch(async (error: unknown) => {
      // The caller may catch this error and still commit its own transaction, so the events must stay with the data they describe.
      // After a database error this insert fails too, and that transaction can only roll back.
      await save().catch(() => undefined);
      throw error;
    });
    await save();
    return result;
  });
}

async function lockAuditChain(transaction: AppDatabase, workspaceId: string): Promise<AuditChainHead> {
  // The workspace row first, as in workspace-billing.ts: archiving takes both locks in this order too.
  const workspace = await transaction.queryOne<{ id: string }>(
    "SELECT w.id, pg_advisory_xact_lock(hashtext($2)) FROM (SELECT id FROM neo_workspaces WHERE id = $1 FOR KEY SHARE) w", [workspaceId, `neo-workspace-audit:${workspaceId}`],
  );
  if (!workspace) throw new NeoWorkspaceAuditError("not_found", "Workspace not found.");
  // A separate statement: only a snapshot taken after the lock is granted includes the previous writer's last event.
  const previous = await transaction.queryOne<{ sequence_number: number; digest_sha256: string }>(
    "SELECT sequence_number, digest_sha256 FROM neo_workspace_audit_events WHERE workspace_id = $1 ORDER BY sequence_number DESC LIMIT 1",
    [workspaceId],
  );
  return { sequenceNumber: previous?.sequence_number ?? 0, digest: previous?.digest_sha256 };
}

function nextAuditRow(head: AuditChainHead, event: {
  workspaceId: string; actor: NeoWorkspaceAuditActor; action: string; subjectType: string; subjectId: string;
  correlationId: string; metadata: Record<string, unknown>; metadataJson: string; now: string;
}): AuditRow {
  const { workspaceId, actor, action, subjectType, subjectId, correlationId, metadata, metadataJson, now } = event;
  const sequenceNumber = head.sequenceNumber + 1;
  const id = createSortableId(new Date(now));
  const previousDigest = head.digest;
  const digestSha256 = computeAuditDigest({
    id, workspaceId, sequenceNumber, actorType: actor.type, ...(actor.userId ? { actorUserId: actor.userId } : {}),
    action, subjectType, subjectId, correlationId, metadata, ...(previousDigest ? { previousDigest } : {}), createdAt: now,
  });
  head.sequenceNumber = sequenceNumber;
  head.digest = digestSha256;
  return {
    id, workspace_id: workspaceId, sequence_number: sequenceNumber, actor_type: actor.type, actor_user_id: actor.userId ?? null,
    action, subject_type: subjectType, subject_id: subjectId, correlation_id: correlationId, metadata_json: metadataJson,
    previous_digest: previousDigest ?? null, digest_sha256: digestSha256, created_at: now,
  };
}

async function insertAuditRows(transaction: AppDatabase, rows: readonly AuditRow[]): Promise<void> {
  const column = (key: keyof AuditRow) => rows.map((row) => row[key]);
  await transaction.execute(
    `INSERT INTO neo_workspace_audit_events (
      id, workspace_id, sequence_number, actor_type, actor_user_id, action, subject_type, subject_id, correlation_id,
      metadata_json, previous_digest, digest_sha256, created_at
    ) SELECT * FROM unnest(
      $1::text[], $2::text[], $3::int[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[],
      $10::text[], $11::text[], $12::text[], $13::text[])`,
    [column("id"), column("workspace_id"), column("sequence_number"), column("actor_type"), column("actor_user_id"), column("action"),
      column("subject_type"), column("subject_id"), column("correlation_id"), column("metadata_json"), column("previous_digest"),
      column("digest_sha256"), column("created_at")],
  );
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
  const grantActions = NEO_PUBLIC_ACCESS_ACTIONS;
  const invitationActions = new Set<string>([actions.invitationCreated, actions.invitationAccepted, actions.invitationRevoked]);
  const memberActions = new Set<string>([
    actions.memberAdded, actions.memberRoleChanged, actions.memberSuspended, actions.memberReactivated, actions.memberRevoked,
  ]);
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
    [NEO_APPLICATION_LIFECYCLE_ACTIONS.definitionRetired]: "Application retired",
    [grantActions.issued]: "Public access grant issued",
    [grantActions.revoked]: "Public access grant revoked",
  };
  const rows = await db.query<Pick<AuditRow, "action" | "metadata_json" | "created_at" | "sequence_number" | "subject_id" | "actor_type" | "actor_user_id"> & {
    actor_member_id: string | null;
    actor_member_status: NeoWorkspaceMemberStatus | null;
    actor_role_key: string | null;
  }>(
    `SELECT e.action, e.metadata_json, e.created_at, e.sequence_number, e.subject_id, e.actor_type, e.actor_user_id,
            m.id AS actor_member_id, m.status AS actor_member_status, r.key AS actor_role_key
     FROM neo_workspace_audit_events e
     LEFT JOIN neo_workspace_members m ON m.workspace_id = e.workspace_id AND m.user_id = e.actor_user_id
     LEFT JOIN neo_workspace_roles r ON r.workspace_id = m.workspace_id AND r.id = m.role_id
     WHERE e.workspace_id = $1 AND e.action = ANY($2::text[])
       AND ($3::bigint IS NULL OR e.sequence_number < $3)
     ORDER BY e.sequence_number DESC LIMIT 51`,
    [context.workspaceId, Object.keys(labels), input.before ?? null],
  );
  const events = rows.slice(0, 50).map((row) => {
    const metadata = parseMetadata(row.metadata_json);
    const before = auditSnapshot(metadata.before);
    const after = auditSnapshot(metadata.after);
    const isInvitation = invitationActions.has(row.action);
    const isMemberEvent = isInvitation || memberActions.has(row.action);
    const isRoleChange = row.action === actions.memberRoleChanged;
    const grantScope = row.action === grantActions.issued || row.action === grantActions.revoked
      ? NEO_PUBLIC_ACCESS_SCOPE_TYPES.find((scope) => scope === after?.scopeType) : undefined;
    return {
      row, before, after, isInvitation, isMemberEvent, isRoleChange, grantScope,
      beforeScopes: isRoleChange ? historyScopes(before?.scopes) : undefined,
      afterScopes: isMemberEvent ? historyScopes(after?.scopes) : undefined,
      programmeId: grantScope === "programme" && typeof after?.scopeRef === "string" ? after.scopeRef : undefined,
    };
  });
  const applicationIds = [...new Set(events.flatMap(({ beforeScopes, afterScopes }) =>
    [...(beforeScopes ?? []), ...(afterScopes ?? [])].filter(({ type }) => type === "application").map(({ ref }) => ref),
  ))];
  const applications = applicationIds.length ? await db.query<{ id: string; key: string }>(
    "SELECT id, key FROM neo_application_definitions WHERE workspace_id = $1 AND id = ANY($2::text[])",
    [context.workspaceId, applicationIds],
  ) : [];
  const applicationKeys = new Map(applications.map(({ id, key }) => [id, key]));
  const programmeIds = [...new Set(events.flatMap(({ programmeId }) => programmeId ? [programmeId] : []))];
  const programmes = programmeIds.length ? await db.query<{ id: string; key: string }>(
    "SELECT id, key FROM neo_programme_instances WHERE workspace_id = $1 AND id = ANY($2::text[])",
    [context.workspaceId, programmeIds],
  ) : [];
  const programmeKeys = new Map(programmes.map(({ id, key }) => [id, key]));
  const reference = (id: string) => createHash("sha256").update(canonicalJson([context.workspaceId, id])).digest("hex").slice(0, 10);
  const describeScopes = (scopes: ReturnType<typeof historyScopes>) => {
    if (!scopes) return "Scope unavailable";
    if (!scopes.length) return "None";
    return scopes.map(({ type, ref }) => {
      if (type === "workspace") return ref === context.workspaceId ? "Whole workspace" : "Unavailable workspace";
      if (type === "branch") return `Branch · ${reference(ref)}`;
      const key = applicationKeys.get(ref);
      return key ? `Application: ${key}` : "Unavailable application";
    }).join(", ");
  };
  return {
    entries: events.map(({ row, before, after, isInvitation, isMemberEvent, isRoleChange, beforeScopes, afterScopes, grantScope, programmeId }) => {
      const isVersion = row.action === versionPublished;
      const isRoleEdit = row.action === actions.roleCreated || row.action === actions.roleUpdated;
      const isGrant = row.action === grantActions.issued || row.action === grantActions.revoked;
      const version = after?.versionNumber;
      const key = isGrant ? undefined : historyKey(after?.key ?? after?.roleKey);
      const previousRole = isRoleChange ? historyKey(before?.roleKey) : undefined;
      const noAccessChange = isRoleChange && previousRole !== undefined && previousRole === key
        && beforeScopes !== undefined && afterScopes !== undefined && canonicalJson(beforeScopes) === canonicalJson(afterScopes);
      const actorId = row.actor_member_id ?? row.actor_user_id;
      const actorRoleAtEvent = row.actor_user_id && (
        (row.action === actions.invitationAccepted && after?.acceptedByUserId === row.actor_user_id)
        || (row.action === actions.memberAdded && after?.userId === row.actor_user_id)
      ) ? key : undefined;
      const currentActorLabel = row.actor_member_status === "active"
        ? (actorRoleAtEvent ? undefined : historyKey(row.actor_role_key))
        : row.actor_member_status;
      const programmeKey = programmeId ? programmeKeys.get(programmeId) : undefined;
      const permissions = (snapshot: Record<string, unknown> | undefined) =>
        Array.isArray(snapshot?.permissions) ? snapshot.permissions.filter((value: unknown): value is NeoWorkspacePermission =>
          typeof value === "string" && NEO_WORKSPACE_PERMISSIONS.includes(value as NeoWorkspacePermission)) : undefined;
      return {
        sequence: row.sequence_number,
        date: row.created_at,
        label: noAccessChange ? "No access change" : labels[row.action]!,
        key,
        previousRole,
        version: isVersion && typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : undefined,
        previousPermissions: isRoleEdit ? permissions(before) : undefined,
        permissions: isRoleEdit ? permissions(after) : undefined,
        memberChange: isMemberEvent ? {
          scope: isRoleChange ? `${describeScopes(beforeScopes)} → ${describeScopes(afterScopes)}` : describeScopes(afterScopes),
          subjectLabel: isInvitation ? "Affected invitee" : "Affected member",
          member: `${key ?? previousRole ?? (isInvitation ? "Invitee" : "Member")} · ${reference(row.subject_id)}`,
          actor: actorId ? `${actorRoleAtEvent ?? "User"} · ${reference(actorId)}${currentActorLabel ? ` (currently: ${currentActorLabel})` : ""}`
            : row.actor_type === "public_token" ? "Public access" : "System",
        } : undefined,
        grant: isGrant ? {
          reference: reference(row.subject_id),
          scope: grantScope === "programme" ? (programmeKey ? `Programme · ${programmeKey}` : "Unavailable programme") : grantScope,
          capabilities: NEO_PUBLIC_ACCESS_CAPABILITIES.filter((capability) =>
            Array.isArray(after?.capabilities) && after.capabilities.includes(capability)),
        } : undefined,
      };
    }),
    olderThan: rows.length > 50 ? rows[49]!.sequence_number : undefined,
  };
}

function historyKey(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : undefined;
}

function historyScopes(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  const scopes: { type: "workspace" | "branch" | "application"; ref: string }[] = [];
  for (const entry of value) {
    const scope = auditSnapshot(entry);
    if (!scope || typeof scope.ref !== "string"
      || (scope.type !== "workspace" && scope.type !== "branch" && scope.type !== "application")) return undefined;
    scopes.push({ type: scope.type, ref: scope.ref });
  }
  return scopes.sort((a, b) => a.type.localeCompare(b.type) || a.ref.localeCompare(b.ref));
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
