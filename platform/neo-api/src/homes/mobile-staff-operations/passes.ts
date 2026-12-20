import type { AppDatabase } from "../../shared/db";
import { normalizeNigerianWhatsAppPhone } from "../../shared/phone";
import {
  confirmHomesAccessGrant,
  createHomesAccessProduct,
  expireHomesAccessGrants,
  revokeHomesAccessGrant,
  stageHomesAccessGrant,
  type HomesAccessGrant,
  type HomesAccessProduct,
} from "../homes-access";

import { recordPlatformAudit, recordStaffActionEvent } from "./audit";
import { assertStaffTenant, requireStaffCapability } from "./capability";
import type { StaffAccessGrantItem, StaffActor } from "./types";

type GrantRow = {
  id: string;
  tenant_id: string;
  participant_id: string;
  product_id: string;
  product_version: number;
  benefits_json: string;
  source: HomesAccessGrant["source"];
  payment_evidence_id: string | null;
  status: HomesAccessGrant["status"];
  version: number;
  review_digest: string;
  starts_at: string | null;
  expires_at: string | null;
  activated_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
  product_code?: string;
  product_duration_hours?: number;
  canonical_phone?: string;
};

export function maskPhone(phone: string): string {
  const value = phone.trim();
  if (value.length <= 6) return "•".repeat(value.length);
  const head = value.slice(0, 4);
  const tail = value.slice(-3);
  return `${head}${"•".repeat(Math.max(value.length - 7, 1))}${tail}`;
}

export async function listAccessProducts(db: AppDatabase, actor: StaffActor): Promise<HomesAccessProduct[]> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageAccessPasses");
  const rows = await db.query<{
    id: string; tenant_id: string; code: string; version: number; duration_hours: number;
    benefits_json: string; status: HomesAccessProduct["status"]; created_at: string; updated_at: string;
  }>(
    "SELECT * FROM homes_access_products WHERE tenant_id = $1 ORDER BY code, version",
    [actor.tenantId],
  );
  return rows.map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    code: row.code,
    version: row.version,
    durationHours: row.duration_hours,
    benefits: JSON.parse(row.benefits_json) as HomesAccessProduct["benefits"],
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export async function listAccessGrants(
  db: AppDatabase,
  actor: StaffActor,
  input: { status?: string; participantId?: string; limit?: number; offset?: number } = {},
): Promise<StaffAccessGrantItem[]> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageAccessPasses");
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const rows = await db.query<GrantRow>(
    `SELECT grants.*, products.code AS product_code, products.duration_hours AS product_duration_hours,
            participants.canonical_phone AS canonical_phone
     FROM homes_access_grants grants
     JOIN homes_access_products products ON products.id = grants.product_id AND products.tenant_id = grants.tenant_id
     JOIN homes_participants participants ON participants.id = grants.participant_id AND participants.tenant_id = grants.tenant_id
     WHERE grants.tenant_id = $1
       AND ($2::text IS NULL OR grants.status = $2)
       AND ($3::text IS NULL OR grants.participant_id = $3)
     ORDER BY grants.created_at DESC, grants.id DESC
     LIMIT $4 OFFSET $5`,
    [actor.tenantId, input.status?.trim() || null, input.participantId?.trim() || null, limit, input.offset ?? 0],
  );
  return rows.map((row) => ({
    grant: mapGrant(row),
    productCode: row.product_code ?? "",
    productDurationHours: row.product_duration_hours ?? 0,
    participantPhoneMasked: maskPhone(row.canonical_phone ?? ""),
  }));
}

/** Staff lookup by exact phone. Listings only ever expose the masked number. */
export async function findParticipantForStaff(
  db: AppDatabase,
  actor: StaffActor,
  phoneNumber: string,
): Promise<{ participantId: string; phoneMasked: string }> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageAccessPasses");
  const phone = normalizeNigerianWhatsAppPhone(phoneNumber);
  const row = await db.queryOne<{ id: string; canonical_phone: string }>(
    "SELECT id, canonical_phone FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2",
    [actor.tenantId, phone],
  );
  if (!row) throw new Error("No Homes participant matches that phone number in this tenant.");
  return { participantId: row.id, phoneMasked: maskPhone(row.canonical_phone) };
}

export async function createAccessProduct(
  db: AppDatabase,
  actor: StaffActor,
  input: { reason?: string; code: string; version: number; durationHours: number; benefits: HomesAccessProduct["benefits"]; status?: HomesAccessProduct["status"]; sourceEventId: string; traceId: string; now?: string },
): Promise<HomesAccessProduct> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageAccessPasses");
  const product = await createHomesAccessProduct(db, {
    tenantId: actor.tenantId,
    code: input.code,
    version: input.version,
    durationHours: input.durationHours,
    benefits: input.benefits,
    status: input.status ?? "active",
    now: input.now,
  });
  await recordStaffActionEvent(db, {
    tenantId: actor.tenantId,
    actorUserId: actor.userId,
    actorRole: actor.role,
    actionType: "create_access_product",
    subjectType: "homes_access_product",
    subjectId: product.id,
    reason: input.reason || `Access product ${product.code} v${product.version} published.`,
    outcome: product.status,
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    metadata: { code: product.code, version: product.version, durationHours: product.durationHours },
    now: input.now,
  });
  return product;
}

/** Operations grants are one-time per participant/product version in the owning access domain. */
export async function assertOperationsGrantAvailable(db: AppDatabase, actor: StaffActor, participantId: string, productId: string): Promise<void> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageAccessPasses");
  const existing = await db.queryOne<{ status: string }>(
    "SELECT status FROM homes_access_grants WHERE tenant_id = $1 AND participant_id = $2 AND product_id = $3 AND source = 'operations' AND status IN ('active','expired','revoked') LIMIT 1",
    [actor.tenantId, participantId, productId],
  );
  if (existing) throw new Error(`An operations pass for this product version is already ${existing.status}. Create a new product version to grant another pass.`);
}

/**
 * Grant activation reuses the Homes access domain: the grant is created in
 * pending review with the domain's own digest and confirmation token, so the
 * benefits and expiry rules stay in one place.
 */
export async function stageStaffAccessGrant(
  db: AppDatabase,
  actor: StaffActor,
  input: { participantId: string; productId: string; urgencyAccessEnabled: boolean; expiresAt: string; sourceEventId: string; traceId: string; now?: string },
): Promise<{ grant: HomesAccessGrant; summary: string; token: string }> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageAccessPasses");
  await assertOperationsGrantAvailable(db, actor, input.participantId, input.productId);
  const staged = await stageHomesAccessGrant(db, {
    enabled: input.urgencyAccessEnabled,
    tenantId: actor.tenantId,
    participantId: input.participantId,
    actorId: actor.userId,
    conversationIdentity: await conversationIdentityFor(db, actor.tenantId, input.participantId),
    productId: input.productId,
    source: "operations",
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    expiresAt: input.expiresAt,
    now: input.now,
  });
  await recordStaffActionEvent(db, {
    tenantId: actor.tenantId,
    actorUserId: actor.userId,
    actorRole: actor.role,
    actionType: "stage_access_grant",
    subjectType: "homes_access_grant",
    subjectId: staged.grant.id,
    reason: "Urgency access grant staged for confirmation.",
    outcome: staged.grant.status,
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    metadata: { productId: input.productId, participantId: input.participantId },
    now: input.now,
  });
  return staged;
}

export async function confirmStaffAccessGrant(
  db: AppDatabase,
  actor: StaffActor,
  input: { participantId: string; grantId: string; token: string; urgencyAccessEnabled: boolean; reason?: string; sourceEventId: string; traceId: string; now?: string },
): Promise<HomesAccessGrant> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageAccessPasses");
  const grant = await confirmHomesAccessGrant(db, {
    enabled: input.urgencyAccessEnabled,
    tenantId: actor.tenantId,
    grantId: input.grantId,
    participantId: input.participantId,
    actorId: actor.userId,
    conversationIdentity: await conversationIdentityFor(db, actor.tenantId, input.participantId),
    token: input.token,
    confirmationEventId: input.sourceEventId,
    traceId: input.traceId,
    now: input.now,
  });
  await recordStaffActionEvent(db, {
    tenantId: actor.tenantId,
    actorUserId: actor.userId,
    actorRole: actor.role,
    actionType: "activate_access_grant",
    subjectType: "homes_access_grant",
    subjectId: grant.id,
    reason: input.reason || "Urgency access grant activated after staff confirmation.",
    outcome: grant.status,
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    metadata: { participantId: grant.participantId, expiresAt: grant.expiresAt ?? null },
    now: input.now,
  });
  await recordPlatformAudit(db, actor, {
    action: "homes.access_grant.activated",
    entityType: "homes_access_grant",
    entityId: grant.id,
    before: null,
    after: { status: grant.status, expiresAt: grant.expiresAt ?? null, participantId: grant.participantId },
  });
  return grant;
}

export async function revokeStaffAccessGrant(
  db: AppDatabase,
  actor: StaffActor,
  input: { participantId: string; grantId: string; reason: string; sourceEventId: string; traceId: string; now?: string },
): Promise<HomesAccessGrant> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageAccessPasses");
  const reason = input.reason.trim();
  if (!reason) throw new Error("Revoking an access pass requires a reason.");
  const grant = await revokeHomesAccessGrant(db, {
    tenantId: actor.tenantId,
    grantId: input.grantId,
    participantId: input.participantId,
    actorId: actor.userId,
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    now: input.now,
  });
  await recordStaffActionEvent(db, {
    tenantId: actor.tenantId,
    actorUserId: actor.userId,
    actorRole: actor.role,
    actionType: "revoke_access_grant",
    subjectType: "homes_access_grant",
    subjectId: grant.id,
    reason,
    outcome: grant.status,
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    metadata: { participantId: grant.participantId },
    now: input.now,
  });
  await recordPlatformAudit(db, actor, {
    action: "homes.access_grant.revoked",
    entityType: "homes_access_grant",
    entityId: grant.id,
    before: null,
    // IDs and status only: the staff reason stays on the staff action event.
    after: { status: grant.status, participantId: grant.participantId },
  });
  return grant;
}

/**
 * Staff expiry reuses the domain expiry service: the grant's expiry is moved
 * to now and the domain sweeps it, so the status and the access event stay
 * exactly what the scheduled expiry would have produced.
 */
export async function expireStaffAccessGrant(
  db: AppDatabase,
  actor: StaffActor,
  input: { grantId: string; reason: string; sourceEventId: string; traceId: string; now?: string },
): Promise<{ expired: number; status: string }> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageAccessPasses");
  const reason = input.reason.trim();
  if (!reason) throw new Error("Expiring an access pass requires a reason.");
  const now = input.now ?? new Date().toISOString();
  const changed = await db.execute(
    "UPDATE homes_access_grants SET expires_at = $1, updated_at = $2 WHERE id = $3 AND tenant_id = $4 AND status = 'active'",
    [now, now, input.grantId, actor.tenantId],
  );
  if (Number(changed.changes) !== 1) throw new Error("Homes access grant is not active and cannot be expired.");
  const expired = await expireHomesAccessGrants(db, actor.tenantId, now, input.grantId);
  await recordStaffActionEvent(db, {
    tenantId: actor.tenantId,
    actorUserId: actor.userId,
    actorRole: actor.role,
    actionType: "expire_access_grant",
    subjectType: "homes_access_grant",
    subjectId: input.grantId,
    reason,
    outcome: "expired",
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    metadata: { expiredSelectedGrant: expired },
    now,
  });
  return { expired, status: "expired" };
}

async function conversationIdentityFor(db: AppDatabase, tenantId: string, participantId: string): Promise<string> {
  const row = await db.queryOne<{ canonical_phone: string }>(
    "SELECT canonical_phone FROM homes_participants WHERE tenant_id = $1 AND id = $2",
    [tenantId, participantId],
  );
  if (!row) throw new Error("Homes participant is unavailable in this tenant.");
  return `whatsapp:${row.canonical_phone}`;
}

function mapGrant(row: GrantRow): HomesAccessGrant {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    participantId: row.participant_id,
    productId: row.product_id,
    productVersion: row.product_version,
    benefits: JSON.parse(row.benefits_json) as HomesAccessGrant["benefits"],
    source: row.source,
    ...(row.payment_evidence_id ? { paymentEvidenceId: row.payment_evidence_id } : {}),
    status: row.status,
    version: row.version,
    reviewDigest: row.review_digest,
    ...(row.starts_at ? { startsAt: row.starts_at } : {}),
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    ...(row.activated_at ? { activatedAt: row.activated_at } : {}),
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
