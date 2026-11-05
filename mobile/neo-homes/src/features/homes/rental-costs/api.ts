import { apiFetch } from "@/lib/local-api";
import type { RentalCostBreakdown, RentalCostExtraction, RentalCostReview, RentalCostsInput, RentalFeeType } from "./types";

const root = "/api/homes/rental-costs";
export class RentalCostsApiError extends Error {
  constructor(message: string, public status: number, public field?: string) { super(message); }
}
async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await apiFetch(`${root}${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const value = await response.json();
  if (!response.ok) throw new RentalCostsApiError(value.message ?? "Costs could not be loaded. Refresh and try again.", response.status, value.field);
  return value as T;
}
export const rentalCostsApi = {
  feeTypes: () => request<{ feeTypes: RentalFeeType[] }>("/fee-types"),
  extract: (description: string) => request<RentalCostExtraction>("/extract", "POST", { description }),
  listing: (id: string) => request<{ input: RentalCostsInput | null; costs: RentalCostBreakdown | null; listingVersion: number }>(`/listings/${encodeURIComponent(id)}`),
  draft: (id: string, expectedVersion: number, costs: RentalCostsInput) => request(`/listings/${encodeURIComponent(id)}/draft`, "PUT", { expectedVersion, costs }),
  review: (id: string, expectedVersion: number, costs: RentalCostsInput, requestKey: string) => request<{ review: RentalCostReview }>(`/listings/${encodeURIComponent(id)}/review`, "POST", { expectedVersion, costs, requestKey }),
  confirm: (id: string, review: RentalCostReview) => request<{ review: RentalCostReview }>(`/listings/${encodeURIComponent(id)}/confirm`, "POST", { reviewId: review.id, digest: review.digest, confirmed: true }),
  match: (id: string) => request<{ costs: RentalCostBreakdown | null; listingVersion: number }>(`/matches/${encodeURIComponent(id)}`),
  staff: (id: string) => request<{ costs: RentalCostBreakdown | null; listingVersion: number }>(`/staff/${encodeURIComponent(id)}`),
};
