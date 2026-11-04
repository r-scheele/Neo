import { useLocalSearchParams } from "expo-router";

import { DraftView } from "@/features/homes/listings-flow";

// The draft summary. Opening it without a listing id resumes the account's
// current draft, so the search-agent "List an apartment" shortcut still works.
export default function ListingDraft() {
  const params = useLocalSearchParams<{ listing?: string }>();
  const listingId = typeof params.listing === "string" ? params.listing : undefined;
  return <DraftView listingId={listingId} ensureDraft={!listingId} />;
}
