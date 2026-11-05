import type { HomesListingDraftStep, HomesMobileListingOwnerView } from "./types";

/**
 * Generative UI payload contract. The generative host renderer is owned by the
 * search-agent lane; this lane only supplies typed card data and action
 * envelopes. The shapes match the published shared contract exactly so the
 * renderer can consume them without a lane-specific adapter.
 */
export type HomesListingsCardType = "listing_draft_review_card" | "listing_missing_fields_card";

export type HomesListingsActionEnvelope = {
  actionType: string;
  subjectId?: string;
  version?: number;
  confirmationId?: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
};

export type HomesListingsCardAction = {
  id: string;
  label: string;
  tone?: "primary" | "secondary" | "danger";
  action: HomesListingsActionEnvelope;
};

export type HomesListingsCard<TType extends HomesListingsCardType = HomesListingsCardType, TData = Record<string, unknown>> = {
  id: string;
  type: TType;
  title: string;
  subtitle?: string;
  version?: number;
  requiresExplicitConfirmation?: boolean;
  data: TData;
  actions?: HomesListingsCardAction[];
};

export type HomesListingMissingFieldsCardData = {
  listingId: string;
  listingVersion: number;
  status: string;
  listerRole?: string;
  missingFields: string[];
  nextStep: HomesListingDraftStep;
  steps: HomesListingDraftStep[];
};

export type HomesListingDraftReviewCardData = {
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
  fees: Array<{ label: string; amountMinorUnits: number; cadence: string; dueTiming: string }>;
  mediaCounts: {
    interior: number;
    walkthrough: number;
    exterior: number;
    surroundings: number;
  };
  availabilityDate?: string;
  areaLabel?: string;
  hasExactLocation: boolean;
  missingFields: string[];
};

export function homesListingMissingFieldsCard(
  draft: HomesMobileListingOwnerView,
): HomesListingsCard<"listing_missing_fields_card", HomesListingMissingFieldsCardData> {
  return {
    id: `listing-missing-fields:${draft.id}`,
    type: "listing_missing_fields_card",
    title: draft.nextStep.title,
    subtitle: draft.nextStep.prompt,
    version: draft.version,
    data: {
      listingId: draft.id,
      listingVersion: draft.version,
      status: draft.status,
      listerRole: draft.listerRole,
      missingFields: draft.missingFields,
      nextStep: draft.nextStep,
      steps: draft.steps,
    },
    actions: draft.missingFields.length === 0 ? [] : [
      {
        id: "continue-listing",
        label: `Continue: ${draft.nextStep.title}`,
        tone: "primary",
        action: {
          actionType: "listing_draft_continue",
          subjectId: draft.id,
          version: draft.version,
          idempotencyKey: `listing-draft-continue:${draft.id}:v${draft.version}:${draft.nextStep.id}`,
          payload: { listingId: draft.id, step: draft.nextStep.id, missingFields: draft.missingFields },
        },
      },
    ],
  };
}

export function homesListingDraftReviewCard(
  draft: HomesMobileListingOwnerView,
  input: { summary?: string; confirmationToken?: string } = {},
): HomesListingsCard<"listing_draft_review_card", HomesListingDraftReviewCardData> {
  const mediaCounts = { interior: 0, walkthrough: 0, exterior: 0, surroundings: 0 };
  for (const media of draft.media) {
    if (media.status !== "private_draft" && media.status !== "approved") continue;
    mediaCounts[media.classification] += 1;
  }
  const data: HomesListingDraftReviewCardData = {
    listingId: draft.id,
    listingVersion: draft.version,
    reviewDigest: draft.reviewDigest,
    status: draft.status,
    summary: input.summary ?? "",
    apartmentType: draft.apartmentType,
    rentMinorUnits: draft.rentMinorUnits,
    currency: draft.currency,
    rentPeriod: draft.rentPeriod,
    rentPeriodsDueUpfront: draft.rentPeriodsDueUpfront,
    feesConfirmed: draft.feesConfirmed,
    fees: draft.fees.map((fee) => ({
      label: fee.label,
      amountMinorUnits: fee.amountMinorUnits,
      cadence: fee.cadence,
      dueTiming: fee.dueTiming,
    })),
    mediaCounts,
    availabilityDate: draft.availabilityDate,
    areaLabel: draft.areaLabel,
    hasExactLocation: draft.hasExactLocation,
    missingFields: draft.missingFields,
  };
  const complete = draft.missingFields.length === 0;
  return {
    id: `listing-draft-review:${draft.id}`,
    type: "listing_draft_review_card",
    title: "Review your listing",
    subtitle: complete ? "Everything is filled in. Publish when you are ready." : `${draft.missingFields.length} detail(s) still need attention.`,
    version: draft.version,
    requiresExplicitConfirmation: true,
    data,
    actions: complete && draft.status === "review" && input.confirmationToken ? [
      {
        id: "publish-listing",
        label: "Publish listing",
        tone: "primary",
        action: {
          actionType: "listing_publish",
          subjectId: draft.id,
          version: draft.version,
          ...(input.confirmationToken ? { confirmationId: input.confirmationToken } : {}),
          idempotencyKey: `listing-publish:${draft.id}:v${draft.version}`,
          payload: {
            listingId: draft.id,
            listingVersion: draft.version,
            reviewDigest: draft.reviewDigest,
            confirmationToken: input.confirmationToken,
          },
        },
      },
      {
        id: "keep-private",
        label: "Keep private",
        tone: "secondary",
        action: {
          actionType: "listing_keep_private",
          subjectId: draft.id,
          version: draft.version,
          idempotencyKey: `listing-keep-private:${draft.id}:v${draft.version}`,
          confirmationId: input.confirmationToken,
          payload: { listingId: draft.id, confirmationToken: input.confirmationToken },
        },
      },
    ] : [],
  };
}
