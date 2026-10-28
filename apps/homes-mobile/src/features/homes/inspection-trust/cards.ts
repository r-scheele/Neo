import type { InspectionAgentCard, ListingTrustSummary } from "./types";

/** Data ports for the shared generative card host. The host owns rendering and navigation. */
export type InspectionAgentGenerativeCard = {
  id: string;
  type: "inspection_agent_card";
  title: string;
  data: { listingId: string; agent: InspectionAgentCard };
};

export type ListingTrustGenerativeCard = {
  id: string;
  type: "listing_trust_badge_card";
  title: string;
  data: { trust: ListingTrustSummary };
};
