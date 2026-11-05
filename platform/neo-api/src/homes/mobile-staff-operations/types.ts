export type { HomesMobileRouteContext, HomesMobileFeatureHandler } from "../homes-mobile-router";
export type { HomesMobileSession } from "../homes-mobile-auth";

import type { AppDatabase } from "../../shared/db";
import type { UserRole } from "../../shared/domain";
import type { HomesAccessGrant, HomesAccessProduct } from "../homes-access";
import type { HomesListingMediaClassification, HomesListingMediaStatus, HomesListingStatus } from "../homes-listings";
import type { InspectionAgent, InspectionRequest, InspectionService, InspectionSlot } from "../mobile-inspection-trust/types";

export type StaffRole = Extract<UserRole, "super_admin" | "ops_admin" | "support_admin">;

/**
 * The staff identity a service call runs under. Every capability check reads
 * this, so a caller can never widen its own authority by sending a role.
 */
export type StaffActor = {
  userId: string;
  role: StaffRole;
  tenantId: string;
  phoneNumber: string;
  /** Mobile session id, used to bind confirmations to one session. */
  sessionId: string;
  name?: string;
};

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

/**
 * Port owned by the inspection-trust lane. The staff lane never duplicates the
 * inspection domain; it only reads evidence and asks for a badge decision.
 */
export type StaffInspectionTrustPort = {
  getListingTrustEvidence(input: {
    tenantId: string;
    listingId: string;
    listingVersion: number;
  }): Promise<StaffInspectionEvidenceSummary | undefined>;
  reviewVerifiedBadge?(input: {
    tenantId: string;
    listingId: string;
    listingVersion: number;
    actorUserId: string;
    decision: "approve_verified" | "reject_verified" | "revoke_verified";
    reason: string;
    expiresAt?: string;
    sourceEventId: string;
    traceId: string;
    now?: string;
  }): Promise<StaffInspectionEvidenceSummary>;
};

export type StaffModerationListingItem = {
  id: string;
  tenantId: string;
  ownerParticipantId: string;
  status: HomesListingStatus;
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
    items: Array<{
      id: string;
      classification: HomesListingMediaClassification;
      mediaType: "photo" | "video";
      status: HomesListingMediaStatus;
    }>;
  };
  openReportCount: number;
  inspectionTrust: StaffInspectionEvidenceSummary;
  publishedAt?: string;
  rejectedAt?: string;
  withdrawnAt?: string;
  updatedAt: string;
  createdAt: string;
};

export type StaffAbuseReportStatus = "open" | "reviewing" | "resolved" | "dismissed";

export type StaffAbuseReportItem = {
  id: string;
  tenantId: string;
  listingId: string;
  listingStatus: HomesListingStatus;
  listingAreaLabel?: string;
  listingApartmentType?: string;
  listingVersion: number;
  reporterParticipantId: string;
  reason: string;
  details?: string;
  status: StaffAbuseReportStatus;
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
  grant: HomesAccessGrant;
  productCode: string;
  productDurationHours: number;
  participantPhoneMasked: string;
};

export type StaffActivityCategory = "listing" | "search" | "connection" | "access" | "journey" | "confirmation" | "staff";

export type StaffActivityHistoryFilter = {
  category?: "all" | StaffActivityCategory;
  subjectId?: string;
  actorId?: string;
  fromTimestamp?: string;
  toTimestamp?: string;
  limit?: number;
  offset?: number;
};

export type StaffActivityHistoryEntry = {
  id: string;
  category: StaffActivityCategory;
  eventType: string;
  subjectType: string;
  subjectId: string;
  actorId: string;
  sourceEventId: string;
  summary: string;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type StaffPerformanceDashboardFilter = {
  fromTimestamp?: string;
  toTimestamp?: string;
  areaLabel?: string;
};

export type StaffPerformanceMetricDefinition = {
  key: string;
  label: string;
  value: number | null;
  unit: "count" | "seconds" | "ratio";
  formula: string;
  sourceTable: string;
};

export type StaffPerformanceDashboard = {
  tenantId: string;
  filter: {
    fromTimestamp: string | null;
    toTimestamp: string | null;
    areaLabel: string | null;
  };
  generatedAt: string;
  metrics: {
    listingsCreated: number;
    listingsPublished: number;
    listingsRejected: number;
    listingsWithCanonicalCoordinates: number;
    listingsWithExteriorMedia: number;
    activeSearches: number;
    qualifiedMatches: number;
    deliveredAlerts: number;
    interestsExpressed: number;
    introductionsCompleted: number;
    abuseReportsTotal: number;
    abuseReportsOpen: number;
    abuseReportsResolved: number;
    notificationOptOuts: number;
    activeAccessGrants: number | null;
    listingCompletionSecondsAverage: number | null;
    publicationToFirstInterestSecondsAverage: number | null;
    qualifiedMatchRate: number;
    alertToInterestRate: number;
    introductionRate: number;
    duplicateOrAbuseRate: number;
    notificationOptOutRate: number;
  };
  definitions: StaffPerformanceMetricDefinition[];
};

export type StaffApprovedTesterItem = {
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

export type StaffLaunchControlsState = {
  tenantId: string;
  flags: StaffLaunchFlags;
  version: number;
  updatedByUserId?: string;
  updatedAt: string;
  productionDefaultSafe: boolean;
  betaAccessMode: "allowlist" | "open";
  approvedTesters: StaffApprovedTesterItem[];
  activeTesterCount: number;
  qualificationStatus: {
    qualified: boolean;
    candidateSha256?: string;
    issues: string[];
    rollbackSteps: readonly string[];
  };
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

export type StaffConsequentialConfirmationStage = {
  confirmationId: string;
  token: string;
  actionType: StaffActionType;
  subjectId: string;
  displayedSummary: string;
  expiresAt: string;
};

export type StaffOperationsOverview = {
  inspectionAgents: (InspectionAgent & { slots: InspectionSlot[] })[];
  inspectionRequests: (InspectionRequest & { listingLabel: string; eligibleAgentIds: string[] })[];
  inspectionServices: readonly InspectionService[];
  capability: StaffCapabilitySummary;
  listings: StaffModerationListingItem[];
  abuseReports: StaffAbuseReportItem[];
  accessProducts: HomesAccessProduct[];
  accessGrants: StaffAccessGrantItem[];
  activityHistory: StaffActivityHistoryEntry[];
  dashboard: StaffPerformanceDashboard;
  launchControls: StaffLaunchControlsState;
};

export type StaffOperationsCard = {
  kind: "homes_staff_operations_summary";
  tenantId: string;
  role: StaffRole;
  pendingModerationCount: number;
  openAbuseReportsCount: number;
  activeAccessGrantsCount: number;
  activeApprovedTestersCount: number;
  homesEnabled: boolean;
  route: "/homes/staff-operations";
};

