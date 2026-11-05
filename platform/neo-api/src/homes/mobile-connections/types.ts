import type { RentalCostBreakdown } from "../homes-rental-costs";
/**
 * Typed contracts for the Neo Homes mobile interest and introductions lane.
 *
 * The mobile app reads the same records the WhatsApp channel writes, so every
 * shape here is a projection of the canonical Homes tables. Nothing in this
 * module may carry an exact location or a contact number before the existing
 * mutual consent rules allow it.
 */

/** Where a connection request currently stands, for either party. */
export type HomesConnectionRequestStatus =
  /** The seeker staged a review and has not confirmed it yet. */
  | "awaiting_confirmation"
  /** The seeker confirmed interest; the lister has not answered yet. */
  | "awaiting_approval"
  /** Both people consented; contact details were shared. */
  | "introduced"
  /** The lister declined the request. */
  | "declined"
  /** The seeker withdrew before an introduction happened. */
  | "withdrawn"
  /** The request expired before anybody answered it. */
  | "expired";

/** Which side of a match a request belongs to. */
export type HomesConnectionParty = "seeker" | "lister";

/** What the lister answered to a request. */
export type HomesConnectionConsentState = "pending" | "consented" | "declined";

/** Public listing facts. Never carries coordinates or a street address. */
export type HomesConnectionListingSummary = {
  matchId: string;
  listingId: string;
  apartmentType: string | null;
  areaLabel: string | null;
  rentMinorUnits: number | null;
  rentPeriod: "monthly" | "annual" | null;
  availabilityDate: string | null;
  /** Why this listing matched the seeker's search. */
  reasons: string[];
  /** Supplier reported costs. Never an amount the platform invented. */
  rentalCosts?: RentalCostBreakdown;
  upfront: { knownMinorUnits: number; complete: boolean; unknowns: string[]; lines: string[] };
};

/** Contact details released by mutual consent. */
export type HomesConnectionContact = { name: string | null; phone: string };

export type HomesConnectionContactProjection = {
  visible: boolean;
  canonicalPhone: string | null;
  basis: "owner" | "staff" | "completed_introduction" | "not_authorized";
};

/** A request the seeker sent, with its detailed status. Feature 27 and 32. */
export type HomesInterestRequest = {
  interestId: string;
  matchId: string;
  listing: HomesConnectionListingSummary;
  status: HomesConnectionRequestStatus;
  listerConsent: HomesConnectionConsentState;
  expressedAt: string | null;
  updatedAt: string;
  /** Plain wording of what happens next, for the app to show verbatim. */
  nextStep: string;
};

/** A person interested in one of my listings. Feature 28. */
export type HomesInterestedPerson = {
  interestId: string;
  matchId: string;
  listing: HomesConnectionListingSummary;
  status: HomesConnectionRequestStatus;
  /** A masked identity. No phone number before mutual consent. */
  seeker: { label: string };
  expressedAt: string | null;
  updatedAt: string;
};

/** A completed introduction with the contact details both sides agreed to share. Feature 31. */
export type HomesConnection = {
  introductionId: string;
  matchId: string;
  interestId: string;
  viewerParty: "seeker" | "lister";
  listing: HomesConnectionListingSummary;
  otherParty: HomesConnectionContact | null;
  contact: HomesConnectionContactProjection;
  introducedAt: string;
};

/** Action envelope the generative UI host understands. */
export type HomesGenerativeActionEnvelope = {
  actionType: string;
  subjectId?: string;
  version?: number;
  confirmationId?: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
};

/** The card the app shows before a seeker sends interest. Feature 27. */
export type HomesInterestConfirmCard = {
  id: string;
  type: "interest_confirm_card";
  title: string;
  subtitle?: string;
  version: number;
  requiresExplicitConfirmation: true;
  data: {
    interestId: string;
    matchId: string;
    listing: HomesConnectionListingSummary;
    status: HomesConnectionRequestStatus;
    reviewExpiresAt: string;
    /** The wording of the consent the seeker gives by sending interest. */
    consentNote: string;
  };
  actions: Array<{ id: string; label: string; tone?: "primary" | "secondary" | "danger"; action: HomesGenerativeActionEnvelope }>;
};

/** The card the app shows to a lister who has a request waiting. Feature 29. */
export type HomesMutualConsentCard = {
  id: string;
  type: "mutual_consent_card";
  title: string;
  subtitle?: string;
  version: number;
  requiresExplicitConfirmation: true;
  data: {
    interestId: string;
    matchId: string;
    listing: HomesConnectionListingSummary;
    seeker: { label: string };
    status: HomesConnectionRequestStatus;
    reviewExpiresAt: string | null;
    /** Plain wording of what sharing contact details means. */
    consentNote: string;
  };
  actions: Array<{ id: string; label: string; tone?: "primary" | "secondary" | "danger"; action: HomesGenerativeActionEnvelope }>;
};

/** The card that explains where a request stands. Feature 32. */
export type HomesConnectionStatusCard = {
  id: string;
  type: "connection_status_card";
  title: string;
  subtitle?: string;
  version: number;
  data: {
    interestId: string;
    matchId: string;
    listing: HomesConnectionListingSummary;
    status: HomesConnectionRequestStatus;
    listerConsent: HomesConnectionConsentState;
    otherParty: HomesConnectionContact | null;
    nextStep: string;
    updatedAt: string;
  };
  actions: Array<{ id: string; label: string; tone?: "primary" | "secondary" | "danger"; action: HomesGenerativeActionEnvelope }>;
};

export type HomesConnectionCard = HomesInterestConfirmCard | HomesMutualConsentCard | HomesConnectionStatusCard;

/** The identity the mobile session is bound to. */
export type HomesConnectionsScope = {
  /** Derived only from the canonical server session, never request data. */
  authorizedStaff?: boolean;
  tenantId: string;
  participantId: string;
  /** Canonical WhatsApp identity, for example "whatsapp:+2348030000001". */
  conversationIdentity: string;
  displayName: string | null;
};

export type HomesConnectionsErrorCode =
  | "invalid_request"
  | "not_found"
  | "forbidden"
  | "conflict"
  | "expired"
  | "already_introduced"
  | "not_allowed";

/** A typed failure the mobile handler maps onto a status code. */
export class HomesConnectionsError extends Error {
  constructor(public readonly code: HomesConnectionsErrorCode, message: string) {
    super(message);
    this.name = "HomesConnectionsError";
  }
}
