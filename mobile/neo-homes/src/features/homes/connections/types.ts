import type { RentalCostBreakdown, MoverThankYouDisplay } from "../rental-costs/types";
import { formatNaira } from "../listings/format";
/**
 * Typed contracts for the Neo Homes interest and introductions screens.
 *
 * These mirror the backend lane at
 * `platform/neo-api/src/homes/mobile-connections` in the canonical backend. The
 * shapes only carry what the consent rules allow: a request never carries a
 * contact number or an exact location before both people agreed.
 */

export type HomesConnectionRequestStatus =
  | "awaiting_confirmation"
  | "awaiting_approval"
  | "introduced"
  | "declined"
  | "withdrawn"
  | "expired";

export type HomesConnectionConsentState = "pending" | "consented" | "declined";

export type HomesConnectionListingSummary = {
  matchId: string;
  listingId: string;
  apartmentType: string | null;
  areaLabel: string | null;
  rentMinorUnits: number | null;
  rentPeriod: "monthly" | "annual" | null;
  availabilityDate: string | null;
  reasons: string[];
  rentalCosts?: RentalCostBreakdown;
  moverThankYou?: MoverThankYouDisplay;
  upfront: { knownMinorUnits: number; complete: boolean; unknowns: string[]; lines: string[] };
};

export type HomesInterestRequest = {
  interestId: string;
  matchId: string;
  listing: HomesConnectionListingSummary;
  status: HomesConnectionRequestStatus;
  listerConsent: HomesConnectionConsentState;
  expressedAt: string | null;
  updatedAt: string;
  nextStep: string;
};

export type HomesInterestedPerson = {
  interestId: string;
  matchId: string;
  listing: HomesConnectionListingSummary;
  status: HomesConnectionRequestStatus;
  seeker: { label: string };
  expressedAt: string | null;
  updatedAt: string;
};

export type HomesConnection = {
  introductionId: string;
  matchId: string;
  interestId: string;
  viewerParty: "seeker" | "lister";
  listing: HomesConnectionListingSummary;
  otherParty: { name: string | null; phone: string } | null;
  contact: { visible: boolean; canonicalPhone: string | null; basis: string };
  introducedAt: string;
};

type OverviewListing = { listing: Pick<HomesConnectionListingSummary, "apartmentType" | "areaLabel"> };

export type ConnectionsOverview = {
  requests: Array<OverviewListing & Pick<HomesInterestRequest, "interestId" | "matchId" | "updatedAt" | "status">>;
  people: Array<OverviewListing & Pick<HomesInterestedPerson, "interestId" | "seeker" | "status">>;
  connections: Array<OverviewListing & Pick<HomesConnection, "introductionId" | "matchId" | "interestId" | "viewerParty" | "introducedAt">>;
};

export type HomesConnectionReview = {
  interestId: string;
  matchId: string;
  status: HomesConnectionRequestStatus;
  listerConsent: HomesConnectionConsentState;
  token: string | null;
  summary: string;
  reviewExpiresAt: string | null;
  idempotent: boolean;
};

export type HomesConnectionConsent = {
  interestId: string;
  matchId: string;
  status: HomesConnectionRequestStatus;
  listerConsent: HomesConnectionConsentState;
  token: string | null;
  summary: string;
  reviewExpiresAt: string | null;
  introductionId: string | null;
  sharedContact: { name: string | null; phone: string } | null;
  idempotent: boolean;
};

export type HomesGenerativeActionEnvelope = {
  actionType: string;
  subjectId?: string;
  version?: number;
  confirmationId?: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
};

export type HomesConnectionCard = {
  id: string;
  type: "interest_confirm_card" | "mutual_consent_card" | "connection_status_card";
  title: string;
  subtitle?: string;
  version?: number;
  requiresExplicitConfirmation?: boolean;
  data: Record<string, unknown>;
  actions: {
    id: string;
    label: string;
    tone?: "primary" | "secondary" | "danger";
    action: HomesGenerativeActionEnvelope;
  }[];
};

/** The wording the app shows for each status. Kept in one place. */
export const connectionStatusLabels: Record<HomesConnectionRequestStatus, string> = {
  awaiting_confirmation: "Awaiting your confirmation",
  awaiting_approval: "Awaiting approval",
  introduced: "Introduced",
  declined: "Declined",
  withdrawn: "Withdrawn",
  expired: "Expired",
};

/** The tone a status badge uses. */
export function connectionStatusTone(status: HomesConnectionRequestStatus): "primary" | "success" | "info" | "promo" {
  switch (status) {
    case "introduced":
      return "success";
    case "awaiting_approval":
      return "info";
    case "awaiting_confirmation":
      return "primary";
    default:
      return "promo";
  }
}

/** A rent amount the way the app writes it. */
export function formatRent(minorUnits: number | null, period: "monthly" | "annual" | null): string {
  if (minorUnits === null) return "Rent not confirmed";
  const amount = formatNaira(minorUnits);
  if (!period) return amount;
  return `${amount} ${period === "monthly" ? "a month" : "a year"}`;
}

/** The date a home becomes available, or a plain fallback. */
export function formatAvailability(date: string | null): string {
  if (!date) return "Ask before connecting";
  const parsed = Date.parse(date);
  if (!Number.isFinite(parsed)) return "Ask before connecting";
  return `Available from ${new Date(parsed).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" })}`;
}

/** Reads the listing and the consent wording out of an interest card. */
export function readInterestConfirmCard(card: HomesConnectionCard | null): {
  listing: HomesConnectionListingSummary;
  consentNote: string;
  reviewExpiresAt: string | null;
} | null {
  if (!card || !["interest_confirm_card", "connection_status_card"].includes(card.type)) return null;
  const data = card.data as { listing?: HomesConnectionListingSummary; consentNote?: string; reviewExpiresAt?: string };
  if (!data.listing) return null;
  return {
    listing: data.listing,
    consentNote: data.consentNote ?? "Contact details are shared only if the other person agrees.",
    reviewExpiresAt: data.reviewExpiresAt ?? null,
  };
}

/** Reads the listing, the masked seeker and the consent wording out of a mutual consent card. */
export function readMutualConsentCard(card: HomesConnectionCard | null): {
  listing: HomesConnectionListingSummary;
  seekerLabel: string;
  consentNote: string;
} | null {
  if (!card || card.type !== "mutual_consent_card") return null;
  const data = card.data as { listing?: HomesConnectionListingSummary; seeker?: { label?: string }; consentNote?: string };
  if (!data.listing) return null;
  return {
    listing: data.listing,
    seekerLabel: data.seeker?.label ?? "Searcher",
    consentNote: data.consentNote ?? "Both people have to agree before contact details are shared.",
  };
}

/** An expired review needs a fresh review before another confirmation. */
export function isExpiredReview(error: Error | null): boolean {
  return error instanceof Error && (error as Error & { status?: number }).status === 410;
}
