import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";

import { recordPlatformAudit, recordStaffActionEvent } from "./audit";
import { assertStaffTenant, requireStaffCapability } from "./capability";
import type { StaffActor, StaffApprovedTesterItem, StaffLaunchControlsState, StaffLaunchFlags } from "./types";

type LaunchRow = {
  tenant_id: string;
  homes_enabled: boolean;
  supply_enabled: boolean;
  demand_enabled: boolean;
  matching_enabled: boolean;
  urgency_access_enabled: boolean;
  inspection_hiring_enabled: boolean;
  closed_beta_enabled: boolean;
  open_beta_enabled: boolean;
  version: number;
  updated_by_user_id: string | null;
  updated_at: string;
};

type TesterRow = {
  id: string;
  tenant_id: string;
  phone_number: string;
  note: string;
  status: "active" | "revoked";
  version: number;
  added_by_user_id: string;
  revoked_by_user_id: string | null;
  revoke_reason: string | null;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
};

export const DEFAULT_LAUNCH_FLAGS: StaffLaunchFlags = {
  homesEnabled: false,
  supplyEnabled: false,
  demandEnabled: false,
  matchingEnabled: false,
  urgencyAccessEnabled: false,
  inspectionHiringEnabled: false,
  closedBetaEnabled: true,
  openBetaEnabled: false,
};

const FLAG_ROLLBACK_STEPS = [
  "Set every product flag off for this tenant: homes, supply, demand, matching, urgency access, inspection hiring, and open beta.",
  "Keep the closed beta allowlist in place so approved testers keep read-only access to their own records.",
  "Preserve Homes records, staff action events, and policy answers for audit, privacy fulfilment, and a reviewed recovery.",
  "Roll back the application release that carried the flag change before reopening any flag.",
] as const;

export async function readLaunchControls(db: AppDatabase, actor: StaffActor): Promise<StaffLaunchControlsState> {
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canViewAuditHistory");
  const row = await db.queryOne<LaunchRow>("SELECT * FROM homes_staff_launch_controls WHERE tenant_id = $1", [actor.tenantId]);
  const testers = await listApprovedTesters(db, actor);
  const flags = row ? mapFlags(row) : { ...DEFAULT_LAUNCH_FLAGS };
  const activeTesters = testers.filter((tester) => tester.status === "active");
  const issues = launchIssues(flags, activeTesters.length);
  return {
    tenantId: actor.tenantId,
    flags,
    version: row?.version ?? 0,
    ...(row?.updated_by_user_id ? { updatedByUserId: row.updated_by_user_id } : {}),
    updatedAt: row?.updated_at ?? new Date().toISOString(),
    productionDefaultSafe: isProductionDefaultSafe(flags),
    betaAccessMode: flags.openBetaEnabled ? "open" : "allowlist",
    approvedTesters: testers,
    activeTesterCount: activeTesters.length,
    qualificationStatus: {
      qualified: false,
      issues: [...issues, "Deployment qualification evidence has not been supplied."],
      rollbackSteps: FLAG_ROLLBACK_STEPS,
    },
  };
}

export async function updateLaunchFlags(
  db: AppDatabase,
  input: {
    actor: StaffActor;
    flags: StaffLaunchFlags;
    reason: string;
    expectedVersion: number;
    sourceEventId: string;
    traceId: string;
    now?: string;
  },
): Promise<StaffLaunchControlsState> {
  const actor = input.actor;
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageLaunchControls");
  const reason = input.reason.trim();
  if (!reason) throw new Error("Changing Homes launch flags requires a reason.");
  const flags = normalizeFlags(input.flags);
  const activeTesterCount = (await listApprovedTesters(db, actor)).filter(tester => tester.status === "active").length;
  const issues = launchIssues(flags, activeTesterCount);
  if (issues.length > 0) throw new Error(`Homes launch flags are inconsistent: ${issues.join(" ")}`);
  const now = input.now ?? new Date().toISOString();
  await db.transaction(async (transaction) => {
    const current = await transaction.queryOne<LaunchRow>(
      "SELECT * FROM homes_staff_launch_controls WHERE tenant_id = $1 FOR UPDATE",
      [actor.tenantId],
    );
    if ((current?.version ?? 0) !== input.expectedVersion) {
      throw new Error("Homes launch flags changed since they were reviewed.");
    }
    if (!current) {
      await transaction.execute(
        `INSERT INTO homes_staff_launch_controls (
           tenant_id, homes_enabled, supply_enabled, demand_enabled, matching_enabled, urgency_access_enabled,
           inspection_hiring_enabled, closed_beta_enabled, open_beta_enabled, version, updated_by_user_id, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,$11)`,
        [actor.tenantId, flags.homesEnabled, flags.supplyEnabled, flags.demandEnabled, flags.matchingEnabled,
          flags.urgencyAccessEnabled, flags.inspectionHiringEnabled, flags.closedBetaEnabled, flags.openBetaEnabled, actor.userId, now],
      );
      return;
    }
    const changed = await transaction.execute(
      `UPDATE homes_staff_launch_controls SET
         homes_enabled = $1, supply_enabled = $2, demand_enabled = $3, matching_enabled = $4, urgency_access_enabled = $5,
         inspection_hiring_enabled = $6, closed_beta_enabled = $7, open_beta_enabled = $8,
         version = version + 1, updated_by_user_id = $9, updated_at = $10
       WHERE tenant_id = $11 AND version = $12`,
      [flags.homesEnabled, flags.supplyEnabled, flags.demandEnabled, flags.matchingEnabled, flags.urgencyAccessEnabled,
        flags.inspectionHiringEnabled, flags.closedBetaEnabled, flags.openBetaEnabled, actor.userId, now, actor.tenantId, input.expectedVersion],
    );
    if (Number(changed.changes) !== 1) throw new Error("Homes launch flags changed since they were reviewed.");
  });
  await recordStaffActionEvent(db, {
    tenantId: actor.tenantId,
    actorUserId: actor.userId,
    actorRole: actor.role,
    actionType: "update_launch_flags",
    subjectType: "homes_staff_launch_controls",
    subjectId: actor.tenantId,
    reason,
    outcome: "flags_updated",
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    metadata: { flags },
    now,
  });
  await recordPlatformAudit(db, actor, {
    action: "homes.launch_flags.updated",
    entityType: "homes_staff_launch_controls",
    entityId: actor.tenantId,
    before: null,
    after: { flags, reason },
  });
  return await readLaunchControls(db, actor);
}

export async function listApprovedTesters(db: AppDatabase, actor: StaffActor): Promise<StaffApprovedTesterItem[]> {
  requireStaffCapability(actor, "canViewAuditHistory");
  const rows = await db.query<TesterRow>(
    "SELECT * FROM homes_approved_testers WHERE tenant_id = $1 ORDER BY status, created_at DESC, id DESC",
    [actor.tenantId],
  );
  return rows.map(mapTester);
}

/**
 * Approved testers are a local allowlist record. Adding one never contacts
 * anybody: no message is sent and no access is granted outside this tenant.
 */
export async function addApprovedTester(
  db: AppDatabase,
  input: { actor: StaffActor; phoneNumber: string; note: string; sourceEventId: string; traceId: string; now?: string },
): Promise<StaffApprovedTesterItem> {
  const actor = input.actor;
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageLaunchControls");
  const phoneNumber = input.phoneNumber.trim();
  if (!/^\+\d{8,15}$/.test(phoneNumber)) throw new Error("An approved tester needs a canonical phone number in international format.");
  const note = input.note.trim().slice(0, 280);
  const now = input.now ?? new Date().toISOString();
  const existing = await db.queryOne<TesterRow>(
    "SELECT * FROM homes_approved_testers WHERE tenant_id = $1 AND phone_number = $2",
    [actor.tenantId, phoneNumber],
  );
  if (existing && existing.status === "active") return mapTester(existing);
  if (existing) {
    const changed = await db.execute(
      `UPDATE homes_approved_testers SET status = 'active', note = $1, added_by_user_id = $2, revoked_by_user_id = NULL,
         revoke_reason = NULL, revoked_at = NULL, version = version + 1, updated_at = $3
       WHERE id = $4 AND tenant_id = $5`,
      [note, actor.userId, now, existing.id, actor.tenantId],
    );
    if (Number(changed.changes) !== 1) throw new Error("Homes approved tester changed before it was restored.");
  } else {
    await db.execute(
      `INSERT INTO homes_approved_testers (id, tenant_id, phone_number, note, status, version, added_by_user_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'active',1,$5,$6,$6)`,
      [randomUUID(), actor.tenantId, phoneNumber, note, actor.userId, now],
    );
  }
  const row = await db.queryOne<TesterRow>(
    "SELECT * FROM homes_approved_testers WHERE tenant_id = $1 AND phone_number = $2",
    [actor.tenantId, phoneNumber],
  );
  if (!row) throw new Error("Homes approved tester could not be read back.");
  await recordStaffActionEvent(db, {
    tenantId: actor.tenantId,
    actorUserId: actor.userId,
    actorRole: actor.role,
    actionType: "add_approved_tester",
    subjectType: "homes_approved_tester",
    subjectId: row.id,
    reason: note || "Approved tester added to the closed beta allowlist.",
    outcome: row.status,
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    // IDs and versions only: the tester's number stays on the tester row, which erasure clears.
    metadata: { testerVersion: row.version },
    now,
  });
  return mapTester(row);
}

export async function revokeApprovedTester(
  db: AppDatabase,
  input: { actor: StaffActor; testerId: string; reason: string; sourceEventId: string; traceId: string; now?: string },
): Promise<StaffApprovedTesterItem> {
  const actor = input.actor;
  assertStaffTenant(actor, actor.tenantId);
  requireStaffCapability(actor, "canManageLaunchControls");
  const reason = input.reason.trim();
  if (!reason) throw new Error("Revoking an approved tester requires a reason.");
  const now = input.now ?? new Date().toISOString();
  const changed = await db.execute(
    `UPDATE homes_approved_testers SET status = 'revoked', revoked_by_user_id = $1, revoke_reason = $2, revoked_at = $3,
       version = version + 1, updated_at = $4
     WHERE id = $5 AND tenant_id = $6 AND status = 'active'`,
    [actor.userId, reason, now, now, input.testerId, actor.tenantId],
  );
  if (Number(changed.changes) !== 1) throw new Error("Homes approved tester is not active and cannot be revoked.");
  const row = await db.queryOne<TesterRow>(
    "SELECT * FROM homes_approved_testers WHERE id = $1 AND tenant_id = $2",
    [input.testerId, actor.tenantId],
  );
  if (!row) throw new Error("Homes approved tester is not available in this tenant.");
  await recordStaffActionEvent(db, {
    tenantId: actor.tenantId,
    actorUserId: actor.userId,
    actorRole: actor.role,
    actionType: "revoke_approved_tester",
    subjectType: "homes_approved_tester",
    subjectId: row.id,
    reason,
    outcome: row.status,
    sourceEventId: input.sourceEventId,
    traceId: input.traceId,
    metadata: { testerVersion: row.version },
    now,
  });
  await recordPlatformAudit(db, actor, {
    action: "homes.approved_tester.revoked",
    entityType: "homes_approved_tester",
    entityId: row.id,
    before: { status: "active" },
    after: { status: "revoked", reason },
  });
  return mapTester(row);
}

export function launchIssues(flags: StaffLaunchFlags, activeTesterCount: number): string[] {
  const issues: string[] = [];
  if (!flags.homesEnabled && (flags.supplyEnabled || flags.demandEnabled || flags.matchingEnabled
    || flags.urgencyAccessEnabled || flags.inspectionHiringEnabled || flags.openBetaEnabled)) {
    issues.push("Homes is off while another product flag is on.");
  }
  if (flags.matchingEnabled && (!flags.supplyEnabled || !flags.demandEnabled)) {
    issues.push("Matching needs both supply and demand enabled.");
  }
  if (flags.openBetaEnabled && !flags.closedBetaEnabled) {
    issues.push("Open beta needs closed beta enabled.");
  }
  if (flags.openBetaEnabled && activeTesterCount > 0) {
    issues.push("Open beta needs an empty closed beta allowlist.");
  }
  return issues;
}

export function isProductionDefaultSafe(flags: StaffLaunchFlags): boolean {
  return !flags.homesEnabled && !flags.supplyEnabled && !flags.demandEnabled && !flags.matchingEnabled
    && !flags.urgencyAccessEnabled && !flags.inspectionHiringEnabled && !flags.openBetaEnabled;
}

function normalizeFlags(flags: StaffLaunchFlags): StaffLaunchFlags {
  if (!flags || Object.keys(DEFAULT_LAUNCH_FLAGS).some(key => typeof flags[key as keyof StaffLaunchFlags] !== "boolean") || Object.keys(flags).some(key => !(key in DEFAULT_LAUNCH_FLAGS))) throw new Error("Every launch flag must be an explicit boolean.");
  return {
    homesEnabled: flags.homesEnabled,
    supplyEnabled: flags.supplyEnabled,
    demandEnabled: flags.demandEnabled,
    matchingEnabled: flags.matchingEnabled,
    urgencyAccessEnabled: flags.urgencyAccessEnabled,
    inspectionHiringEnabled: flags.inspectionHiringEnabled,
    closedBetaEnabled: flags.closedBetaEnabled,
    openBetaEnabled: flags.openBetaEnabled,
  };
}

function mapFlags(row: LaunchRow): StaffLaunchFlags {
  return {
    homesEnabled: row.homes_enabled,
    supplyEnabled: row.supply_enabled,
    demandEnabled: row.demand_enabled,
    matchingEnabled: row.matching_enabled,
    urgencyAccessEnabled: row.urgency_access_enabled,
    inspectionHiringEnabled: row.inspection_hiring_enabled,
    closedBetaEnabled: row.closed_beta_enabled,
    openBetaEnabled: row.open_beta_enabled,
  };
}

function mapTester(row: TesterRow): StaffApprovedTesterItem {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    phoneNumber: row.phone_number,
    note: row.note,
    status: row.status,
    version: row.version,
    addedByUserId: row.added_by_user_id,
    ...(row.revoked_by_user_id ? { revokedByUserId: row.revoked_by_user_id } : {}),
    ...(row.revoke_reason ? { revokeReason: row.revoke_reason } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.revoked_at ? { revokedAt: row.revoked_at } : {}),
  };
}

/** Foundation intersects these candidate controls with its deployment/config gates. */
export async function readTenantLaunchPolicy(db: AppDatabase, tenantId: string): Promise<{ flags: StaffLaunchFlags; approvedPhones: string[] }> {
  if (!tenantId.trim()) throw new Error("A tenant is required.");
  const row = await db.queryOne<LaunchRow>("SELECT * FROM homes_staff_launch_controls WHERE tenant_id = $1", [tenantId]);
  const testers = await db.query<{ phone_number: string }>("SELECT phone_number FROM homes_approved_testers WHERE tenant_id = $1 AND status = 'active' ORDER BY phone_number", [tenantId]);
  return { flags: row ? mapFlags(row) : { ...DEFAULT_LAUNCH_FLAGS }, approvedPhones: testers.map(tester => tester.phone_number) };
}
