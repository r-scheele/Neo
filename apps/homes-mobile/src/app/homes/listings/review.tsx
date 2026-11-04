import { useLocalSearchParams } from "expo-router";

import { ReviewView } from "@/features/homes/listings-flow";

// The review page and its publish confirmation sheet.
export default function ListingReview() {
  const params = useLocalSearchParams<{ listing?: string }>();
  const listingId = typeof params.listing === "string" ? params.listing : undefined;
  return <ReviewView listingId={listingId} />;
}
