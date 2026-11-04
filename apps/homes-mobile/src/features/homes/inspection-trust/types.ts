/**
 * The view models of the inspection and listing trust feature.
 *
 * They mirror the backend records one to one, so a screen never has to guess
 * what a field means. The names here are the names the shared transport
 * sends.
 */

export type InspectionService = "listing_inspection" | "move_in_check" | "condition_report" | "fraud_screening";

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

export type InspectionEvidence = {
  id: string;
  requestId: string;
  bookingId?: string;
  listingId: string;
  kind: "photo" | "checklist" | "note";
  listingMediaId?: string;
  checklist?: Record<string, unknown>;
  notes?: string;
  visibility: "requester" | "staff_operations" | "public";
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

export type VerificationState = "unverified" | "pending_review" | "verified" | "rejected" | "revoked" | "expired";

export type ListingTrustSummary = {
  listingId: string;
  verification: {
    state: VerificationState;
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
    level: "phone_linked" | "document_reviewed" | "none";
    status: "pending" | "verified" | "rejected" | "expired" | "revoked" | "none";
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

export type AgentQuote = {
  agent: InspectionAgentCard;
  slots: InspectionSlot[];
};
