import { useLocalSearchParams } from "expo-router";

import { PublishedView } from "@/features/homes/listings-flow";

// One owned listing. Drafts and reviews branch to the draft summary once the
// record loads; published, expired, rejected and withdrawn listings render the
// published detail with its withdrawal sheet.
export default function ListingDetail() {
  const params = useLocalSearchParams<{ id?: string; listing?: string }>();
  const listingId =
    typeof params.id === "string" && params.id
      ? params.id
      : typeof params.listing === "string"
        ? params.listing
        : undefined;
  return <PublishedView listingId={listingId} />;
}
