/**
 * The staff operations payloads the mobile app consumes. They mirror the
 * backend lane's own types; the backend is the only authority for any value
 * shown here.
 */

import type { InspectionAgentCard, InspectionRequest, InspectionService, InspectionSlot } from "../inspection-trust/types";

export type StaffRole = "super_admin" | "ops_admin" | "support_admin";

export type StaffCapability = {
  canManageInspections: boolean;
  canModerateListings: boolean;
  canReviewAbuseReports: boolean;
  canManageAccessPasses: boolean;
  canViewAuditHistory: boolean;
  canViewPerformanceDashboard: boolean;
  canManageLaunchControls: boolean;
};

export type StaffCapabilitySummary = StaffCapability & {
  userId: string;
  name?: string;
  phoneNumber: string;
  role: StaffRole;
  tenantId: string;
};

export type StaffInspectionEvidenceSummary = {
  inspectionId?: string;
  listingId: string;
  listingVersion: number;
  inspectorName?: string;
  inspectionStatus: "none" | "requested" | "scheduled" | "completed" | "disputed" | "cancelled";
  verifiedBadgeStatus: "unverified" | "pending_review" | "verified" | "rejected" | "revoked" | "expired";
  checklistPassed?: boolean;
  evidenceMediaCount: number;
  duplicateOrFraudSignals: string[];
  reportSummary?: string;
  verifiedExpiresAt?: string;
  updatedAt?: string;
};

export type StaffListingItem = {
  id: string;
  tenantId: string;
  ownerParticipantId: string;
  status: string;
  apartmentType?: string;
  areaLabel?: string;
  rentMinorUnits?: number;
  currency?: string;
  rentPeriod?: "monthly" | "annual";
  feesConfirmed: boolean;
  availabilityDate?: string;
  hasCanonicalLocation: boolean;
  locationSource?: string;
  version: number;
  reviewDigest?: string;
  missingFields: string[];
  mediaSummary: {
    total: number;
    approved: number;
    privateDraft: number;
    interiorOrWalkthrough: number;
    exteriorOrSurroundings: number;
    items: { id: string; classification: string; mediaType: "photo" | "video"; status: string }[];
  };
  openReportCount: number;
  inspectionTrust: StaffInspectionEvidenceSummary;
  publishedAt?: string;
  rejectedAt?: string;
  withdrawnAt?: string;
  updatedAt: string;
  createdAt: string;
};

export type StaffAbuseReportItem = {
  id: string;
  tenantId: string;
  listingId: string;
  listingStatus: string;
  listingAreaLabel?: string;
  listingApartmentType?: string;
  listingVersion: number;
  reporterParticipantId: string;
  reason: string;
  details?: string;
  status: "open" | "reviewing" | "resolved" | "dismissed";
  escalation?: { reason: string; actorUserId: string; createdAt: string };
  inspectionDispute?: { requestId?: string };
  outcomeReason?: string;
  reviewedByUserId?: string;
  reviewedAt?: string;
  version: number;
  sourceEventId: string;
  createdAt: string;
  updatedAt: string;
};

export type StaffAccessGrantItem = {
  grant: {
    id: string;
    participantId: string;
    productId: string;
    status: string;
    benefits: string[];
    source: string;
    startsAt?: string;
    expiresAt?: string;
    activatedAt?: string;
    revokedAt?: string;
    createdAt: string;
    updatedAt: string;
  };
  productCode: string;
  productDurationHours: number;
  participantPhoneMasked: string;
};

export type StaffAccessProduct = {
  id: string;
  code: string;
  version: number;
  durationHours: number;
  benefits: string[];
  status: string;
};

export type StaffActivityEntry = {
  id: string;
  category: "listing" | "search" | "connection" | "access" | "journey" | "confirmation" | "staff";
  eventType: string;
  subjectType: string;
  subjectId: string;
  actorId: string;
  sourceEventId: string;
  summary: string;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type StaffMetricDefinition = {
  key: string;
  label: string;
  value: number | null;
  unit: "count" | "seconds" | "ratio";
  formula: string;
  sourceTable: string;
};

export type StaffDashboard = {
  tenantId: string;
  filter: { fromTimestamp: string | null; toTimestamp: string | null; areaLabel: string | null };
  generatedAt: string;
  metrics: Record<string, number | null>;
  definitions: StaffMetricDefinition[];
};

export type StaffApprovedTester = {
  id: string;
  tenantId: string;
  phoneNumber: string;
  note: string;
  status: "active" | "revoked";
  version: number;
  addedByUserId: string;
  revokedByUserId?: string;
  revokeReason?: string;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
};

export type StaffLaunchFlags = {
  homesEnabled: boolean;
  supplyEnabled: boolean;
  demandEnabled: boolean;
  matchingEnabled: boolean;
  urgencyAccessEnabled: boolean;
  inspectionHiringEnabled: boolean;
  closedBetaEnabled: boolean;
  openBetaEnabled: boolean;
};

export type StaffLaunchControls = {
  tenantId: string;
  flags: StaffLaunchFlags;
  version: number;
  updatedByUserId?: string;
  updatedAt: string;
  productionDefaultSafe: boolean;
  betaAccessMode: "allowlist" | "open";
  approvedTesters: StaffApprovedTester[];
  activeTesterCount: number;
  qualificationStatus: { qualified: boolean; candidateSha256?: string; issues: string[]; rollbackSteps: readonly string[] };
};

export type StaffOverview = {
  inspectionAgents: StaffInspectionAgent[];
  inspectionRequests: (InspectionRequest & { listingLabel: string; eligibleAgentIds: string[] })[];
  inspectionServices: InspectionService[];
  capability: StaffCapabilitySummary;
  listings: StaffListingItem[];
  abuseReports: StaffAbuseReportItem[];
  accessProducts: StaffAccessProduct[];
  accessGrants: StaffAccessGrantItem[];
  activityHistory: StaffActivityEntry[];
  dashboard: StaffDashboard;
  launchControls: StaffLaunchControls;
};

export type StaffInspectionAgent = Omit<InspectionAgentCard, "rating" | "openSlotCount"> & {
  participantId: string;
  status: "active" | "paused" | "retired";
  approvedAt: string;
  approvalReference: string;
  version: number;
  slots: InspectionSlot[];
};

export type StaffConfirmationStage = {
  confirmationId: string;
  token: string;
  actionType: string;
  subjectId: string;
  displayedSummary: string;
  expiresAt: string;
};

export type StaffActionType =
  | "register_inspection_agent"
  | "publish_inspection_slots"
  | "assign_inspection_agent"
  | "create_access_product"
  | "expire_access_grant"
  | "add_approved_tester"
  | "approve_verified"
  | "reject_verified"
  | "revoke_verified"
  | "reject_listing"
  | "resolve_abuse_report"
  | "activate_access_grant"
  | "revoke_access_grant"
  | "update_launch_flags"
  | "revoke_approved_tester";
