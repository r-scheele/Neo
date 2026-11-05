import { apiJson, LocalApiError } from "@/lib/local-api";

import { listingsPaths } from "./paths";
import type {
  HomesListingDraft,
  HomesListingDraftReviewCard,
  HomesListingMissingFieldsCard,
  HomesListingReview,
  HomesListingSummary,
} from "./types";

export type HomesListingRequestOptions = {
  /** Stable per-action key so a retried request is never applied twice. */
  idempotencyKey?: string;
};

async function listingsJson<T>(path: string, init?: RequestInit): Promise<T> {
  return await apiJson<T>(path, init);
}

export async function fetchMyListings(): Promise<HomesListingSummary[]> {
  const result = await listingsJson<{ listings: HomesListingSummary[] }>(listingsPaths.root());
  return result.listings;
}

export async function fetchDraft(listingId?: string): Promise<HomesListingDraft | null> {
  const result = await listingsJson<{ draft: HomesListingDraft | null }>(listingId ? listingsPaths.draftById(listingId) : listingsPaths.draft());
  return result.draft;
}

/** Starts a listing or resumes the one already in progress. */
export async function startDraft(): Promise<{ draft: HomesListingDraft; created: boolean }> {
  return await listingsJson<{ draft: HomesListingDraft; created: boolean }>(listingsPaths.draft(), {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function saveRole(
  listingId: string,
  input: { listerRole: "moving_out" | "landlord" | "agent"; agencyName?: string },
): Promise<HomesListingDraft> {
  const result = await listingsJson<{ draft: HomesListingDraft }>(listingsPaths.role(listingId), {
    method: "PUT",
    body: JSON.stringify(input),
  });
  return result.draft;
}

export async function saveDetails(
  listingId: string,
  input: {
    expectedVersion: number;
    apartmentType?: string;
    rentMinorUnits?: number;
    rentPeriod?: "monthly" | "annual";
    rentPeriodsDueUpfront?: number;
    availabilityDate?: string;
    areaLabel?: string;
    feesConfirmed?: boolean;
  },
): Promise<{ draft: HomesListingDraft; card: HomesListingMissingFieldsCard }> {
  return await listingsJson<{ draft: HomesListingDraft; card: HomesListingMissingFieldsCard }>(
    listingsPaths.details(listingId),
    { method: "PATCH", body: JSON.stringify(input) },
  );
}

export async function saveFee(
  listingId: string,
  input: {
    expectedVersion: number;
    label: string;
    amountMinorUnits: number;
    cadence: "one_time" | "monthly" | "annual" | "unknown";
    dueTiming?: "upfront" | "later" | "unknown";
  },
): Promise<{ draft: HomesListingDraft; card: HomesListingMissingFieldsCard }> {
  return await listingsJson<{ draft: HomesListingDraft; card: HomesListingMissingFieldsCard }>(listingsPaths.fees(listingId), {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export async function removeFee(listingId: string, feeId: string): Promise<HomesListingDraft> {
  const result = await listingsJson<{ draft: HomesListingDraft }>(listingsPaths.fee(listingId, feeId), { method: "DELETE" });
  return result.draft;
}

/** States explicitly that the listing carries no other fees. */
export async function confirmNoFees(listingId: string, expectedVersion: number): Promise<HomesListingDraft> {
  const result = await listingsJson<{ draft: HomesListingDraft }>(listingsPaths.confirmNoFees(listingId), {
    method: "POST",
    body: JSON.stringify({ expectedVersion }),
  });
  return result.draft;
}

export async function saveLocation(
  listingId: string,
  input: { expectedVersion: number; latitude: number; longitude: number },
): Promise<HomesListingDraft> {
  const result = await listingsJson<{ draft: HomesListingDraft }>(listingsPaths.location(listingId), {
    method: "POST",
    body: JSON.stringify(input),
  });
  return result.draft;
}

export async function uploadMedia(
  listingId: string,
  input: {
    expectedVersion: number;
    classification: "interior" | "walkthrough" | "exterior" | "surroundings";
    clientMediaId: string;
    fileName: string;
    contentType: string;
    dataBase64: string;
  },
): Promise<{ draft: HomesListingDraft; media: HomesListingDraft["media"][number]; duplicate: boolean }> {
  return await listingsJson<{ draft: HomesListingDraft; media: HomesListingDraft["media"][number]; duplicate: boolean }>(
    listingsPaths.media(listingId),
    { method: "POST", body: JSON.stringify(input) },
  );
}

export async function removeMedia(listingId: string, mediaId: string): Promise<HomesListingDraft> {
  const result = await listingsJson<{ draft: HomesListingDraft }>(listingsPaths.mediaItem(listingId, mediaId), { method: "DELETE" });
  return result.draft;
}

/** Stages the exact review the lister is asked to confirm. */
export async function stageReview(
  listingId: string,
  expectedVersion: number,
): Promise<{ review: HomesListingReview; card: HomesListingDraftReviewCard }> {
  return await listingsJson<{ review: HomesListingReview; card: HomesListingDraftReviewCard }>(listingsPaths.review(listingId), {
    method: "POST",
    body: JSON.stringify({ expectedVersion }),
  });
}

export async function publishListing(
  listingId: string,
  input: { confirmationToken: string; confirmationEventId?: string },
): Promise<{ draft: HomesListingDraft; matchingWarning?: string }> {
  const result = await listingsJson<{ draft: HomesListingDraft; matchingWarning?: string }>(listingsPaths.publish(listingId), {
    method: "POST",
    body: JSON.stringify(input),
  });
  return result;
}

/** Keeps the listing private and drops the pending publication. */
export async function keepListingPrivate(
  listingId: string,
  input: { confirmationToken: string },
): Promise<HomesListingDraft> {
  const result = await listingsJson<{ draft: HomesListingDraft }>(listingsPaths.cancelPublish(listingId), {
    method: "POST",
    body: JSON.stringify(input),
  });
  return result.draft;
}

export async function withdrawListing(listingId: string): Promise<HomesListingDraft> {
  const result = await listingsJson<{ draft: HomesListingDraft }>(listingsPaths.withdraw(listingId), {
    method: "POST",
    body: JSON.stringify({}),
  });
  return result.draft;
}

/** Turns a service failure into the sentence the lister should read. */
export function listingsErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof LocalApiError) {
    switch (error.code) {
      case "not_authenticated":
        return "Sign in with your WhatsApp number to manage your listings.";
      case "not_found":
        return "That listing is not available in your account.";
      case "forbidden":
        return "This account cannot change that listing.";
      case "conflict":
        return "This listing changed somewhere else. Refresh and try again.";
      case "stale_review":
        return "Your listing changed after the review. Review it again before publishing.";
      case "incomplete_listing":
        return "A few details are still missing before this listing can be published.";
      case "not_editable":
        return "This listing cannot be edited. Start a new draft to list it again.";
      case "invalid_request":
        return "Check the answers in this step. Use a neighbourhood instead of a street address, a real date and valid amounts. Agents also need an agency name.";
      case "server_error":
        return "Your listing could not be updated. Refresh and try again.";
      case "unauthenticated":
        return "Sign in with your WhatsApp number to manage your listings.";
      case "upload_denied":
        return "That file was not accepted. Use a JPG, PNG or WebP photo under 5 MB, or an MP4, MOV or WebM video under 20 MB.";
      default:
        return error.message || fallback;
    }
  }
  return fallback;
}
