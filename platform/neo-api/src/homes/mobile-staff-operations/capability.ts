import type { StaffActor, StaffCapability, StaffCapabilitySummary, StaffRole } from "./types";

export const STAFF_ROLES: readonly StaffRole[] = ["super_admin", "ops_admin", "support_admin"];

const CAPABILITIES: Record<StaffRole, StaffCapability> = {
  // Support reviews abuse reports and reads history and metrics, but never
  // moderates supply, grants access, or changes launch flags.
  support_admin: {
    canManageInspections: false,
    canModerateListings: false,
    canReviewAbuseReports: true,
    canManageAccessPasses: false,
    canViewAuditHistory: true,
    canViewPerformanceDashboard: true,
    canManageLaunchControls: false,
  },
  // Ops moderates supply, reviews reports, and manages access passes. Launch
  // flags stay with super admin because they gate production access.
  ops_admin: {
    canManageInspections: true,
    canModerateListings: true,
    canReviewAbuseReports: true,
    canManageAccessPasses: true,
    canViewAuditHistory: true,
    canViewPerformanceDashboard: true,
    canManageLaunchControls: false,
  },
  super_admin: {
    canManageInspections: true,
    canModerateListings: true,
    canReviewAbuseReports: true,
    canManageAccessPasses: true,
    canViewAuditHistory: true,
    canViewPerformanceDashboard: true,
    canManageLaunchControls: true,
  },
};

export class StaffCapabilityError extends Error {
  constructor(public readonly code: "not_staff" | "capability_required", message: string) {
    super(message);
    this.name = "StaffCapabilityError";
  }
}

export function isStaffRole(value: unknown): value is StaffRole {
  return typeof value === "string" && (STAFF_ROLES as readonly string[]).includes(value);
}

export function staffCapabilitiesFor(role: StaffRole): StaffCapability {
  const capabilities = CAPABILITIES[role];
  if (!capabilities) throw new StaffCapabilityError("not_staff", "This role is not a Homes staff role.");
  return { ...capabilities };
}

export function staffCapabilitySummary(actor: StaffActor): StaffCapabilitySummary {
  return {
    ...staffCapabilitiesFor(actor.role),
    userId: actor.userId,
    ...(actor.name ? { name: actor.name } : {}),
    phoneNumber: actor.phoneNumber,
    role: actor.role,
    tenantId: actor.tenantId,
  };
}

/**
 * Server-side authority check. The mobile client never decides what a staff
 * member may do; the capability is resolved from the verified session role.
 */
export function requireStaffCapability(actor: StaffActor, capability: keyof StaffCapability): StaffCapability {
  const resolved = staffCapabilitiesFor(actor.role);
  if (!resolved[capability]) {
    throw new StaffCapabilityError("capability_required", `Homes staff capability ${capability} is required for this action.`);
  }
  return resolved;
}

export function assertStaffTenant(actor: StaffActor, tenantId: string): void {
  if (!tenantId.trim() || actor.tenantId !== tenantId) {
    throw new StaffCapabilityError("capability_required", "Homes staff operations are limited to the caller's own tenant.");
  }
}
