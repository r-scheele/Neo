/**
 * Types for the Homes inspection and listing trust track.
 *
 * The mobile app never talks to these tables directly. Foundation owns the
 * authenticated transport and resolves the actor, so every function in this
 * folder takes an explicit actor and checks it. Nothing here reads a request
 * header, so a caller can never claim a role the session does not have.
 */

export type InspectionActorRole = "homes_user" | "inspection_agent" | "staff_operations";

/** The caller, as resolved by the shared session layer. */
export type InspectionActor = {
  tenantId: string;
  /** Canonical Homes participant. Missing for a staff session with no participant. */
  participantId?: string;
  /** Set only by the shared staff session. */
  staffRole?: "operations" | "admin";
  staffUserId?: string;
};

/** A resolved actor, with the roles the records actually grant. */
export type ResolvedInspectionActor = {
  tenantId: string;
  participantId?: string;
  /** Kept so staff actions are attributed to the staff member. */
  staffRole?: "operations" | "admin";
  staffUserId?: string;
  roles: InspectionActorRole[];
  agentId?: string;
};

export type InspectionAgentStatus = "active" | "paused" | "retired";
export type InspectionService = "listing_inspection" | "move_in_check" | "condition_report" | "fraud_screening";

/** The checks already offered by the apartment inspection screen. Free private notes are never broadcast. */
export const INSPECTION_CHECKS = ["Room-by-room condition", "Water pressure", "Damp", "Safety", "What the photos don't show"] as const;

export type InspectionAgent = {
  id: string;
  tenantId: string;
  participantId: string;
  displayName: string;
  status: InspectionAgentStatus;
  city: string;
  serviceArea: string;
  services: InspectionService[];
  languages: string[];
  inspectionFeeMinorUnits: number;
  currency: "NGN";
  feeCadence: "per_inspection" | "per_visit";
  cancellationWindowHours: number;
  cancellationFeeMinorUnits: number;
  scopeSummary: string;
  approvalReference: string;
  approvedAt: string;
  approvalExpiresAt: string;
  version: number;
  createdAt: string;
  updatedAt: string;
};

/** What a guest sees about an agent. The participant id and phone stay hidden. */
export type InspectionAgentCard = {
  id: string;
  displayName: string;
  city: string;
  serviceArea: string;
  services: InspectionService[];
  languages: string[];
  inspectionFeeMinorUnits: number;
  currency: "NGN";
  feeCadence: "per_inspection" | "per_visit";
  cancellationWindowHours: number;
  cancellationFeeMinorUnits: number;
  scopeSummary: string;
  approvalExpiresAt: string;
  rating: { average: number | null; count: number };
  openSlotCount: number;
};

export type InspectionSlot = {
  id: string;
  agentId: string;
  startsAt: string;
  endsAt: string;
  status: "open" | "held" | "booked" | "cancelled";
  version: number;
};

export type InspectionRequestStatus =
  | "pending_assignment"
  | "awaiting_confirmation"
  | "confirmed"
  | "in_progress"
  | "completed"
  | "cancelled"
  | "expired"
  | "disputed";

export type InspectionBookingStatus =
  | "confirmed"
  | "rescheduled"
  | "in_progress"
  | "completed"
  | "cancelled"
  | "disputed";

/** The quote a guest reads before confirming. */
export type InspectionQuote = {
  feeMinorUnits: number;
  currency: "NGN";
  cancellationWindowHours: number;
  cancellationFeeMinorUnits: number;
  scope: string;
  quoteVersion: number;
  expiresAt?: string;
};

export type InspectionRequest = {
  id: string;
  tenantId: string;
  listingId: string;
  listingSummary?: { apartmentType: string | null; areaLabel: string | null; rentMinorUnits: number | null; rentPeriod: string | null };
  disputeReview?: { status: "open" | "reviewing" | "resolved" | "dismissed"; reason?: string; escalatedAt?: string; updatedAt: string };
  requesterParticipantId: string;
  agentId?: string;
  status: InspectionRequestStatus;
  scope: string;
  note?: string;
  quote?: InspectionQuote;
  chosenSlotId?: string;
  selectedOfferId?: string;
  preferredStart?: string;
  preferredEnd?: string;
  budgetMinorUnits?: number;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type InspectionBooking = {
  id: string;
  tenantId: string;
  requestId: string;
  agentId: string;
  slotId: string;
  listingId: string;
  requesterParticipantId: string;
  status: InspectionBookingStatus;
  startsAt: string;
  endsAt: string;
  feeMinorUnits: number;
  currency: "NGN";
  cancellationWindowHours: number;
  cancellationFeeMinorUnits: number;
  scope: string;
  confirmedAt: string;
  cancelledAt?: string;
  cancellationReason?: string;
  cancellationFeeAppliedMinorUnits?: number;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type InspectionEvidenceKind = "photo" | "checklist" | "note";
export type InspectionEvidenceVisibility = "requester" | "staff_operations" | "public";

export type InspectionEvidence = {
  id: string;
  requestId: string;
  bookingId?: string;
  listingId: string;
  kind: InspectionEvidenceKind;
  listingMediaId?: string;
  checklist?: Record<string, unknown>;
  notes?: string;
  visibility: InspectionEvidenceVisibility;
  createdByParticipantId: string;
  sourceEventId: string;
  createdAt: string;
};

export type InspectionReport = {
  id: string;
  requestId: string;
  bookingId: string;
  listingId: string;
  agentParticipantId: string;
  status: "submitted" | "under_review" | "closed";
  summary: string;
  findings: string;
  checklist: Record<string, unknown>;
  submittedAt: string;
  createdAt: string;
  updatedAt: string;
};

export type VerificationReviewStatus = "pending" | "verified" | "rejected" | "revoked" | "expired";

export type VerificationReview = {
  id: string;
  listingId: string;
  inspectionReportId?: string;
  status: VerificationReviewStatus;
  evidenceVersion: number;
  reviewedByStaffId?: string;
  reviewNote?: string;
  validFrom?: string;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type ListingRiskSignalKind =
  | "duplicate_listing"
  | "duplicate_media"
  | "price_outlier"
  | "report_cluster"
  | "identity_unverified";

export type ListingRiskSignalStatus = "open" | "in_review" | "dismissed" | "confirmed";

export type ListingRiskSignal = {
  id: string;
  listingId: string;
  kind: ListingRiskSignalKind;
  severity: "low" | "medium" | "high";
  summary: string;
  evidence: Record<string, unknown>;
  status: ListingRiskSignalStatus;
  reviewedByStaffId?: string;
  reviewNote?: string;
  createdAt: string;
  updatedAt: string;
};

export type IdentityCheckLevel = "phone_linked" | "document_reviewed";
export type IdentityCheckStatus = "pending" | "verified" | "rejected" | "expired" | "revoked";

export type IdentityCheck = {
  version: number;
  id: string;
  participantId: string;
  level: IdentityCheckLevel;
  status: IdentityCheckStatus;
  method: string;
  evidenceReference: string;
  reviewedByStaffId?: string;
  reviewNote?: string;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
};

/** The public trust picture of a listing. It never accuses anyone. */
export type ListingTrustSummary = {
  listingId: string;
  verification: {
    state: "unverified" | "pending_review" | "verified" | "rejected" | "revoked" | "expired";
    evidenceVersion?: number;
    validFrom?: string;
    expiresAt?: string;
    reviewedAt?: string;
  };
  inspections: {
    total: number;
    completed: number;
    lastInspectedAt?: string;
    reportAvailable: boolean;
  };
  identity: {
    level: IdentityCheckLevel | "none";
    status: IdentityCheckStatus | "none";
  };
  reputation: {
    publishedListings: number;
    completedInspections: number;
  };
  review?: {
    openSignals: number;
    underReview: number;
  };
};
