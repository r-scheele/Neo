import { enqueueOutboxCommand, type OutboxCommand, type OutboxCommandType } from "../shared/durable-queue";
import type { AppDatabase } from "../shared/db";
import {
  authorizeNeoWorkspacePermission,
  NeoMembershipError,
  type NeoMembershipErrorCode,
  type NeoWorkspaceAuthorization,
  type NeoWorkspacePermission,
  type NeoWorkspaceScope,
} from "./membership";

export type NeoTenantIsolationErrorCode = NeoMembershipErrorCode | "tenant_mismatch" | "invalid_payload" | "invalid_storage_key" | "workspace_inactive";

export class NeoTenantIsolationError extends Error {
  constructor(public readonly code: NeoTenantIsolationErrorCode, message: string) {
    super(message);
    this.name = "NeoTenantIsolationError";
  }
}

export type NeoCoreTenantContext = {
  actorUserId: string;
  workspaceId: string;
  tenantId: string;
  environment: string;
  authorization: NeoWorkspaceAuthorization;
};

export async function resolveNeoCoreTenantContext(db: AppDatabase, input: {
  actorUserId: string;
  workspaceId: string;
  permission: NeoWorkspacePermission;
  scope?: NeoWorkspaceScope;
  initiatedByUserId?: string;
}): Promise<NeoCoreTenantContext> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "permission", "scope", "initiatedByUserId"]), "Tenant context");
  const actorUserId = requiredText(input.actorUserId, "Actor user id", 200);
  const workspaceId = requiredText(input.workspaceId, "Workspace id", 200);
  let authorization: NeoWorkspaceAuthorization;
  try {
    authorization = await authorizeNeoWorkspacePermission(db, {
      actorUserId,
      workspaceId,
      permission: input.permission,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.initiatedByUserId ? { initiatedByUserId: input.initiatedByUserId } : {}),
    });
  } catch (error) {
    if (error instanceof NeoMembershipError) throw new NeoTenantIsolationError(error.code, error.message);
    throw error;
  }
  const workspace = await db.queryOne<{ status: string; environment: string }>(
    "SELECT status, environment FROM neo_workspaces WHERE id = $1",
    [workspaceId],
  );
  if (!workspace) throw new NeoTenantIsolationError("not_found", "Workspace not found.");
  if (workspace.status !== "active") throw new NeoTenantIsolationError("workspace_inactive", "Workspace is not active.");
  return {
    actorUserId,
    workspaceId,
    tenantId: workspaceId,
    environment: workspace.environment,
    authorization,
  };
}

type ProgrammeTarget = { instanceId: string } | { submissionId: string } | { recordId: string };

export async function resolveNeoProgrammeTenantContext(db: AppDatabase, input: {
  actorUserId: string;
  workspaceId: string;
  permission: NeoWorkspacePermission;
}, target: ProgrammeTarget): Promise<NeoCoreTenantContext & { programmeInstanceId: string | undefined }> {
  const workspaceId = requiredText(input.workspaceId, "Workspace id", 200);
  const reference = "instanceId" in target ? target.instanceId : "submissionId" in target ? target.submissionId : target.recordId;
  const id = requiredText(reference, "Programme target id", 200);
  const source = "instanceId" in target
    ? "i.id = $2"
    : "submissionId" in target
      ? "i.id = (SELECT instance_id FROM neo_programme_submissions WHERE workspace_id = $1 AND id = $2)"
      : "i.id = (SELECT instance_id FROM neo_records WHERE workspace_id = $1 AND id = $2)";
  const programme = await db.queryOne<{ id: string; definition_id: string }>(
    `SELECT i.id, i.definition_id FROM neo_programme_instances i WHERE i.workspace_id = $1 AND ${source}`,
    [workspaceId, id],
  );
  // An unresolved target never grants scoped access. Workspace members with the
  // required permission keep the operation's existing not-found response.
  const context = await resolveNeoCoreTenantContext(db, {
    ...input, workspaceId,
    ...(programme ? { scope: { type: "application", ref: programme.definition_id } } : {}),
  });
  return { ...context, programmeInstanceId: programme?.id };
}

const TENANT_KEYS = new Set(["tenantId", "tenant_id", "workspaceId", "workspace_id", "tenant", "workspace"]);
const OWNER_KEYS = new Set(["ownerUserId", "owner_user_id", "ownerId", "owner_id"]);
const ROLE_KEYS = new Set(["roleKey", "role_key", "roleId", "role_id"]);
const MAX_PAYLOAD_BYTES = 65_536;

export function assertNeoCoreTenantPayload(value: unknown, context: NeoCoreTenantContext): void {
  const seen = new WeakSet<object>();
  let nodes = 0;
  let bytes = 0;
  const addBytes = (text: string): void => {
    bytes += Buffer.byteLength(text, "utf8");
    if (bytes > MAX_PAYLOAD_BYTES) throw new NeoTenantIsolationError("invalid_payload", "Payload is too large.");
  };
  const visit = (current: unknown, depth: number): void => {
    nodes += 1;
    if (nodes > 2000) throw new NeoTenantIsolationError("invalid_payload", "Payload is too large.");
    if (depth > 8) throw new NeoTenantIsolationError("invalid_payload", "Payload nesting is too deep.");
    if (current === null) return;
    if (typeof current === "string") {
      addBytes(current);
      return;
    }
    if (typeof current === "boolean") return;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) throw new NeoTenantIsolationError("invalid_payload", "Payload numbers must be finite.");
      return;
    }
    if (typeof current !== "object") throw new NeoTenantIsolationError("invalid_payload", "Payload must contain only JSON values.");
    if (Array.isArray(current)) {
      if (seen.has(current)) throw new NeoTenantIsolationError("invalid_payload", "Payload contains a cycle.");
      seen.add(current);
      for (const item of current) visit(item, depth + 1);
      return;
    }
    if (seen.has(current)) throw new NeoTenantIsolationError("invalid_payload", "Payload contains a cycle.");
    seen.add(current);
    for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
      addBytes(key);
      if (TENANT_KEYS.has(key)) {
        if (typeof child !== "string" || child !== context.tenantId) {
          throw new NeoTenantIsolationError("tenant_mismatch", "Payload tenant does not match the resolved workspace.");
        }
      }
      if (OWNER_KEYS.has(key) || ROLE_KEYS.has(key)) {
        throw new NeoTenantIsolationError("tenant_mismatch", "Payload cannot set server-owned owner or role fields.");
      }
      visit(child, depth + 1);
    }
  };
  visit(value, 0);
}

export function tenantScopedStorageKey(context: Pick<NeoCoreTenantContext, "tenantId">, objectName: string): string {
  if (typeof objectName !== "string") throw new NeoTenantIsolationError("invalid_input", "Storage object name is required.");
  const trimmed = objectName.trim();
  if (!trimmed || trimmed.length > 240 || trimmed.startsWith("/") || trimmed.includes("\\") || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new NeoTenantIsolationError("invalid_storage_key", "Storage object name is invalid.");
  }
  const segments = trimmed.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new NeoTenantIsolationError("invalid_storage_key", "Storage object name cannot contain traversal segments.");
  }
  return `neo-core/${context.tenantId}/${trimmed}`;
}

export function assertNeoCoreTenantStorageKey(context: Pick<NeoCoreTenantContext, "tenantId">, key: string): string {
  if (typeof key !== "string" || !key.startsWith(`neo-core/${context.tenantId}/`)) {
    throw new NeoTenantIsolationError("tenant_mismatch", "Storage key does not belong to the resolved workspace.");
  }
  const remainder = key.slice(`neo-core/${context.tenantId}/`.length);
  if (!remainder || remainder.startsWith("/") || remainder.includes("\\") || /[\u0000-\u001f\u007f]/.test(remainder)) {
    throw new NeoTenantIsolationError("invalid_storage_key", "Storage key is invalid.");
  }
  const segments = remainder.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new NeoTenantIsolationError("invalid_storage_key", "Storage key cannot contain traversal segments.");
  }
  return key;
}

export function assertTenantScopedOutboxCommand(command: Pick<OutboxCommand, "tenantId" | "payload">, context: NeoCoreTenantContext): void {
  if (command.tenantId !== context.tenantId) {
    throw new NeoTenantIsolationError("tenant_mismatch", "Outbox command tenant does not match the resolved workspace.");
  }
  assertNeoCoreTenantPayload(command.payload, context);
}

export type EnqueueTenantScopedOutboxInput<T, TCommandType extends string = OutboxCommandType> = {
  tenantId?: string;
  commandType: TCommandType;
  aggregateType: string;
  aggregateId: string;
  actionId?: string;
  payload: T;
  idempotencyKey: string;
  orderingSequence: number;
  priority?: number;
  provider: string;
  traceId?: string;
  now?: string;
  maxAttempts?: number;
  notBefore?: string;
};

export async function enqueueTenantScopedOutboxCommand<T, TCommandType extends string = OutboxCommandType>(
  db: AppDatabase,
  context: NeoCoreTenantContext,
  input: EnqueueTenantScopedOutboxInput<T, TCommandType>,
): Promise<{ command: OutboxCommand<T, TCommandType>; duplicate: boolean }> {
  assertKnownKeys(input as object, new Set([
    "tenantId", "commandType", "aggregateType", "aggregateId", "actionId", "payload", "idempotencyKey",
    "orderingSequence", "priority", "provider", "traceId", "now", "maxAttempts", "notBefore",
  ]), "Tenant outbox command");
  if (input.tenantId !== undefined && input.tenantId !== context.tenantId) {
    throw new NeoTenantIsolationError("tenant_mismatch", "Outbox command tenant does not match the resolved workspace.");
  }
  assertNeoCoreTenantPayload(input.payload, context);
  const idempotencyKey = requiredText(input.idempotencyKey, "Outbox idempotency key", 160);
  const { tenantId: _ignoredTenantId, idempotencyKey: _ignoredIdempotencyKey, ...rest } = input;
  const result = await enqueueOutboxCommand<T, TCommandType>(db, {
    ...rest,
    tenantId: context.tenantId,
    idempotencyKey: `neo-core:${context.tenantId}:${idempotencyKey}`,
  });
  if (result.duplicate && result.command.tenantId !== context.tenantId) {
    throw new NeoTenantIsolationError("tenant_mismatch", "Outbox idempotency collision belongs to another workspace.");
  }
  return result;
}

export function tenantScopedNotificationTarget(context: NeoCoreTenantContext, input: {
  recipientKey: string; tenantId?: string; workspaceId?: string;
}): { tenantId: string; workspaceId: string; recipientKey: string } {
  assertKnownKeys(input, new Set(["recipientKey", "tenantId", "workspaceId"]), "Notification target");
  assertMatchingTenantInput(input, context);
  const recipientKey = requiredText(input.recipientKey, "Notification recipient", 200);
  return { tenantId: context.tenantId, workspaceId: context.workspaceId, recipientKey };
}

export function tenantScopedPaymentMetadata(context: NeoCoreTenantContext, input: {
  reference: string; amountMinorUnits: number; currency: string; tenantId?: string; workspaceId?: string; metadata?: Record<string, unknown>;
}): { tenantId: string; workspaceId: string; reference: string; amountMinorUnits: number; currency: string; metadata: Record<string, unknown> } {
  assertKnownKeys(input, new Set(["reference", "amountMinorUnits", "currency", "tenantId", "workspaceId", "metadata"]), "Payment metadata");
  assertMatchingTenantInput(input, context);
  const reference = requiredText(input.reference, "Payment reference", 200);
  if (!Number.isSafeInteger(input.amountMinorUnits) || input.amountMinorUnits <= 0) {
    throw new NeoTenantIsolationError("invalid_input", "Payment amount must be a positive integer in minor units.");
  }
  if (typeof input.currency !== "string" || !/^[A-Z]{3}$/.test(input.currency)) {
    throw new NeoTenantIsolationError("invalid_input", "Payment currency must be three uppercase letters.");
  }
  const metadata = input.metadata ?? {};
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    throw new NeoTenantIsolationError("invalid_input", "Payment metadata must be an object.");
  }
  assertNeoCoreTenantPayload(metadata, context);
  let clonedMetadata: Record<string, unknown>;
  try {
    clonedMetadata = structuredClone(metadata);
  } catch {
    throw new NeoTenantIsolationError("invalid_payload", "Payment metadata must be JSON-serializable.");
  }
  return {
    tenantId: context.tenantId,
    workspaceId: context.workspaceId,
    reference,
    amountMinorUnits: input.amountMinorUnits,
    currency: input.currency,
    metadata: clonedMetadata,
  };
}

export type NeoCoreWorkspaceExport = {
  workspace: { id: string; ownerUserId: string; name: string; slug: string; status: string; businessType?: string; address?: string; countryCode: string; city?: string; region?: string; timezone: string; locale: string; currency: string; environment: string; createdAt: string; updatedAt: string; archivedAt?: string };
  roles: Array<{ id: string; key: string; name: string; permissions: string[]; isSystem: boolean; createdAt: string; updatedAt: string }>;
  members: Array<{ id: string; userId: string; roleId: string; roleKey: string; status: string; invitedByUserId?: string; joinedAt: string; updatedAt: string; scopes: Array<{ type: string; ref: string }> }>;
  invitations: Array<{ id: string; invitedPhoneNumber: string; invitedByUserId: string; roleId: string; roleKey: string; scopes: Array<{ type: string; ref: string }>; status: string; expiresAt: string; acceptedByUserId?: string; acceptedAt?: string; revokedAt?: string; createdAt: string; updatedAt: string }>;
  auditEvents: Array<{ id: string; actorType: string; actorId: string; action: string; entityType: string; entityId: string; createdAt: string }>;
};

export async function exportNeoCoreWorkspaceSnapshot(db: AppDatabase, input: { actorUserId: string; workspaceId: string }): Promise<NeoCoreWorkspaceExport> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId"]), "Workspace export");
  const context = await resolveNeoCoreTenantContext(db, {
    actorUserId: input.actorUserId,
    workspaceId: input.workspaceId,
    permission: "workspace.view_audit",
  });
  const workspaceRow = await db.queryOne<Record<string, unknown>>("SELECT * FROM neo_workspaces WHERE id = $1", [context.workspaceId]);
  if (!workspaceRow) throw new NeoTenantIsolationError("not_found", "Workspace not found.");
  const roleRows = await db.query<Record<string, unknown>>(
    "SELECT id, key, name, permissions_json, is_system, created_at, updated_at FROM neo_workspace_roles WHERE workspace_id = $1 ORDER BY key ASC",
    [context.workspaceId],
  );
  const memberRows = await db.query<Record<string, unknown>>(
    `SELECT m.id, m.user_id, m.role_id, r.key AS role_key, m.status, m.invited_by_user_id, m.joined_at, m.updated_at
     FROM neo_workspace_members m
     JOIN neo_workspace_roles r ON r.id = m.role_id AND r.workspace_id = m.workspace_id
     WHERE m.workspace_id = $1 ORDER BY m.joined_at ASC, m.id ASC`,
    [context.workspaceId],
  );
  const invitationRows = await db.query<Record<string, unknown>>(
    `SELECT i.id, i.invited_phone_number, i.invited_by_user_id, i.role_id, r.key AS role_key, i.scopes_json,
            i.status, i.expires_at, i.accepted_by_user_id, i.accepted_at, i.revoked_at, i.created_at, i.updated_at
     FROM neo_workspace_invitations i
     JOIN neo_workspace_roles r ON r.id = i.role_id AND r.workspace_id = i.workspace_id
     WHERE i.workspace_id = $1 ORDER BY i.created_at ASC, i.id ASC`,
    [context.workspaceId],
  );
  const roleIds = roleRows.map((row) => String(row.id));
  const memberIds = memberRows.map((row) => String(row.id));
  const invitationIds = invitationRows.map((row) => String(row.id));
  const entityIds = [context.workspaceId, ...roleIds, ...memberIds, ...invitationIds];
  const placeholders = entityIds.map((_, index) => `$${index + 1}`).join(", ");
  const auditRows = entityIds.length === 0 ? [] : await db.query<Record<string, unknown>>(
    `SELECT id, actor_type, actor_id, action, entity_type, entity_id, created_at
     FROM audit_logs WHERE entity_id IN (${placeholders}) ORDER BY created_at ASC, id ASC`,
    entityIds,
  );
  const scopesByMember = new Map<string, Array<{ type: string; ref: string }>>();
  for (const member of memberRows) {
    const memberId = String(member.id);
    const scopeRows = await db.query<{ scope_type: string; scope_ref: string }>(
      "SELECT scope_type, scope_ref FROM neo_workspace_member_scopes WHERE member_id = $1 ORDER BY scope_type ASC, scope_ref ASC",
      [memberId],
    );
    scopesByMember.set(memberId, scopeRows.map((row) => ({ type: row.scope_type, ref: row.scope_ref })));
  }
  return {
    workspace: {
      id: String(workspaceRow.id),
      ownerUserId: String(workspaceRow.owner_user_id),
      name: String(workspaceRow.name),
      slug: String(workspaceRow.slug),
      status: String(workspaceRow.status),
      ...(workspaceRow.business_type ? { businessType: String(workspaceRow.business_type) } : {}),
      ...(workspaceRow.address ? { address: String(workspaceRow.address) } : {}),
      countryCode: String(workspaceRow.country_code),
      ...(workspaceRow.city ? { city: String(workspaceRow.city) } : {}),
      ...(workspaceRow.region ? { region: String(workspaceRow.region) } : {}),
      timezone: String(workspaceRow.timezone),
      locale: String(workspaceRow.locale),
      currency: String(workspaceRow.currency),
      environment: String(workspaceRow.environment),
      createdAt: String(workspaceRow.created_at),
      updatedAt: String(workspaceRow.updated_at),
      ...(workspaceRow.archived_at ? { archivedAt: String(workspaceRow.archived_at) } : {}),
    },
    roles: roleRows.map((row) => ({
      id: String(row.id),
      key: String(row.key),
      name: String(row.name),
      permissions: safeStringArray(row.permissions_json),
      isSystem: Number(row.is_system) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    })),
    members: memberRows.map((row) => ({
      id: String(row.id),
      userId: String(row.user_id),
      roleId: String(row.role_id),
      roleKey: String(row.role_key),
      status: String(row.status),
      ...(row.invited_by_user_id ? { invitedByUserId: String(row.invited_by_user_id) } : {}),
      joinedAt: String(row.joined_at),
      updatedAt: String(row.updated_at),
      scopes: scopesByMember.get(String(row.id)) ?? [],
    })),
    invitations: invitationRows.map((row) => ({
      id: String(row.id),
      invitedPhoneNumber: String(row.invited_phone_number),
      invitedByUserId: String(row.invited_by_user_id),
      roleId: String(row.role_id),
      roleKey: String(row.role_key),
      scopes: safeScopeArray(row.scopes_json),
      status: String(row.status),
      expiresAt: String(row.expires_at),
      ...(row.accepted_by_user_id ? { acceptedByUserId: String(row.accepted_by_user_id) } : {}),
      ...(row.accepted_at ? { acceptedAt: String(row.accepted_at) } : {}),
      ...(row.revoked_at ? { revokedAt: String(row.revoked_at) } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    })),
    auditEvents: auditRows.map((row) => ({
      id: String(row.id),
      actorType: String(row.actor_type),
      actorId: String(row.actor_id),
      action: String(row.action),
      entityType: String(row.entity_type),
      entityId: String(row.entity_id),
      createdAt: String(row.created_at),
    })),
  };
}

function assertMatchingTenantInput(input: { tenantId?: string; workspaceId?: string }, context: NeoCoreTenantContext): void {
  if (input.tenantId !== undefined && input.tenantId !== context.tenantId) {
    throw new NeoTenantIsolationError("tenant_mismatch", "Tenant does not match the resolved workspace.");
  }
  if (input.workspaceId !== undefined && input.workspaceId !== context.workspaceId) {
    throw new NeoTenantIsolationError("tenant_mismatch", "Workspace does not match the resolved tenant.");
  }
}

function assertKnownKeys(input: object, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new NeoTenantIsolationError("invalid_input", `${label} cannot set unknown or server-owned field: ${key}.`);
  }
}

function requiredText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new NeoTenantIsolationError("invalid_input", `${label} is required.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new NeoTenantIsolationError("invalid_input", `${label} must be 1-${maxLength} printable characters.`);
  }
  return trimmed;
}

function safeStringArray(json: unknown): string[] {
  try {
    const parsed = JSON.parse(String(json));
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function safeScopeArray(json: unknown): Array<{ type: string; ref: string }> {
  try {
    const parsed = JSON.parse(String(json));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is { type: string; ref: string } =>
      typeof item === "object" && item !== null && typeof item.type === "string" && typeof item.ref === "string");
  } catch {
    return [];
  }
}
