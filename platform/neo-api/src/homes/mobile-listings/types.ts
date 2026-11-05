import type { RentalCostBreakdown } from "../homes-rental-costs";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { AppDatabase } from "../../shared/db";

// Single import point for the shared database contract. If the foundation
// publishes `src/storage/database`, this line is the only one that changes.
export type { AppDatabase };

/**
 * The subset of the shared Homes mobile session this lane needs. The foundation
 * session is structurally richer, so the shared context satisfies this shape.
 */
export type HomesMobileListingsSession = {
  sessionId: string;
  tenantId: string;
  routeId?: string | null;
  participantId?: string | null;
  canonicalPhone: string;
  conversationIdentity?: string | null;
  displayName?: string | null;
  isStaff?: boolean;
};

/**
 * The shared route context this lane is handed by the foundation registrar.
 * Every field here is supplied by the host; the lane never builds its own
 * transport, session or database.
 */
export type HomesMobileListingsRouteContext = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  pathname: string;
  db: AppDatabase;
  env: unknown;
  requireSession: () => Promise<HomesMobileListingsSession>;
  readJsonBody: <T = Record<string, unknown>>() => Promise<T>;
  sendJson: (status: number, payload: unknown) => void;
};

export type HomesMobileListingsRouteHandler = (ctx: HomesMobileListingsRouteContext) => Promise<boolean>;

export type HomesListingsErrorCode =
  | "not_authenticated"
  | "forbidden"
  | "not_found"
  | "invalid_request"
  | "conflict"
  | "stale_review"
  | "incomplete_listing"
  | "not_editable"
  | "upload_denied"
  | "server_error";

export class HomesListingsError extends Error {
  constructor(
    readonly code: HomesListingsErrorCode,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "HomesListingsError";
  }
}

export type HomesListerRole = "moving_out" | "landlord" | "agent";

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
  /** Domain-owned missing-field label, when the gap belongs to the Homes domain. */
  missingField?: string;
};

export type HomesMobileListingFeeView = {
  id: string;
  label: string;
  amountMinorUnits: number;
  currency: "NGN";
  cadence: "one_time" | "monthly" | "annual" | "unknown";
  dueTiming: "upfront" | "later" | "unknown";
  refundable?: boolean;
  periodsDueUpfront?: number;
};

export type HomesMobileListingMediaView = {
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

/**
 * Owner-scoped listing projection. Only the owner ever receives this shape, so
 * it may carry the private coordinates and the private draft media.
 */
export type HomesMobileListingOwnerView = {
  id: string;
  status: "draft" | "review" | "published" | "expired" | "withdrawn" | "rejected";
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
  fees: HomesMobileListingFeeView[];
  media: HomesMobileListingMediaView[];
  missingFields: string[];
  steps: HomesListingDraftStep[];
  nextStep: HomesListingDraftStep;
};

/**
 * Public projection. Exact coordinates and private draft media never appear
 * here; only media the owner explicitly published (status `approved`).
 */
export type HomesMobileListingPublicView = {
  id: string;
  status: "published";
  apartmentType?: string;
  rentMinorUnits?: number;
  currency?: "NGN";
  rentPeriod?: "monthly" | "annual";
  rentPeriodsDueUpfront?: number;
  rentalCosts?: RentalCostBreakdown;
  feesConfirmed: boolean;
  availabilityDate?: string;
  areaLabel?: string;
  publishedAt?: string;
  expiresAt?: string;
  fees: HomesMobileListingFeeView[];
  /** Only media the owner published. The status is always `approved` here. */
  media: (Omit<HomesMobileListingMediaView, "status"> & { status: "approved" })[];
};

export type HomesMobileListingSummary = {
  id: string;
  status: "draft" | "review" | "published" | "expired" | "withdrawn" | "rejected";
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
