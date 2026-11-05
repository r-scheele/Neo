import type { RentalCostBreakdown } from "../rental-costs/types";
/**
 * The typed shapes the mobile app exchanges with the Homes listings service.
 * They mirror the lane's backend contract exactly; the shared generative UI
 * host renders the card payloads these screens return.
 */

export type HomesListerRole = "moving_out" | "landlord" | "agent";

export type HomesListingStatus = "draft" | "review" | "published" | "expired" | "withdrawn" | "rejected";

export type HomesListingDraftStepId =
  | "role"
  | "apartment"
  | "rent"
  | "fees"
  | "availability"
  | "area"
  | "location"
  | "media"
  | "review";

export type HomesListingDraftStep = {
  id: HomesListingDraftStepId;
  title: string;
  prompt: string;
  complete: boolean;
  missingField?: string;
};

export type HomesListingFee = {
  id: string;
  label: string;
  amountMinorUnits: number;
  currency: "NGN";
  cadence: "one_time" | "monthly" | "annual" | "unknown";
  dueTiming: "upfront" | "later" | "unknown";
  refundable?: boolean;
  periodsDueUpfront?: number;
};

export type HomesListingMedia = {
  id: string;
  classification: "interior" | "walkthrough" | "exterior" | "surroundings";
  mediaType: "photo" | "video";
  status: "private_draft" | "approved" | "rejected" | "removed";
  originalName: string;
  contentType: string;
  byteSize: number;
  createdAt: string;
  approvedAt?: string;
};

export type HomesListingDraft = {
  id: string;
  status: HomesListingStatus;
  version: number;
  listerRole?: HomesListerRole;
  relationshipLabel?: string;
  agencyName?: string;
  apartmentType?: string;
  rentMinorUnits?: number;
  currency?: "NGN";
  rentPeriod?: "monthly" | "annual";
  rentPeriodsDueUpfront?: number;
  rentalCosts?: RentalCostBreakdown;
  feesConfirmed: boolean;
  availabilityDate?: string;
  areaLabel?: string;
  hasExactLocation: boolean;
  latitude?: number;
  longitude?: number;
  locationSource?: "whatsapp_shared_location" | "whatsapp_pinned_location";
  reviewDigest?: string;
  publishedAt?: string;
  withdrawnAt?: string;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
  fees: HomesListingFee[];
  media: HomesListingMedia[];
  missingFields: string[];
  steps: HomesListingDraftStep[];
  nextStep: HomesListingDraftStep;
};

export type HomesListingSummary = {
  id: string;
  status: HomesListingStatus;
  apartmentType?: string;
  areaLabel?: string;
  rentMinorUnits?: number;
  rentPeriod?: "monthly" | "annual";
  availabilityDate?: string;
  publishedAt?: string;
  withdrawnAt?: string;
  expiresAt?: string;
  updatedAt: string;
  mediaCount: number;
  approvedMediaCount: number;
};

export type HomesListingReview = {
  listingId: string;
  version: number;
  reviewDigest: string;
  confirmationToken: string;
  summary: string;
  rentalCosts?: RentalCostBreakdown;
  expiresAt: string;
  missingFields: string[];
  fees: HomesListingFee[];
  media: HomesListingMedia[];
};

export type HomesListingMissingFieldsCard = {
  id: string;
  type: "listing_missing_fields_card";
  title: string;
  subtitle?: string;
  version?: number;
  data: {
    listingId: string;
    listingVersion: number;
    status: string;
    listerRole?: string;
    missingFields: string[];
    nextStep: HomesListingDraftStep;
    steps: HomesListingDraftStep[];
  };
  actions?: { id: string; label: string; tone?: string; action: { actionType: string; idempotencyKey: string } }[];
};

export type HomesListingDraftReviewCard = {
  id: string;
  type: "listing_draft_review_card";
  title: string;
  subtitle?: string;
  version?: number;
  requiresExplicitConfirmation?: boolean;
  data: {
    listingId: string;
    listingVersion: number;
    reviewDigest?: string;
    status: string;
    summary: string;
    apartmentType?: string;
    rentMinorUnits?: number;
    currency?: string;
    rentPeriod?: string;
    rentPeriodsDueUpfront?: number;
    feesConfirmed: boolean;
    fees: { label: string; amountMinorUnits: number; cadence: string; dueTiming: string }[];
    mediaCounts: { interior: number; walkthrough: number; exterior: number; surroundings: number };
    availabilityDate?: string;
    areaLabel?: string;
    hasExactLocation: boolean;
    missingFields: string[];
  };
  actions?: { id: string; label: string; tone?: string; action: { actionType: string; idempotencyKey: string } }[];
};
