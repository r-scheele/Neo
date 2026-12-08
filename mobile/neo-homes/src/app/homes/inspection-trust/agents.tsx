import { Redirect, useLocalSearchParams } from "expo-router";

/** Existing apartment links now open the renter request and competing-offer flow. */
export default function InspectionAgentsScreen() {
  const { listingId, listingLabel } = useLocalSearchParams<{ listingId?: string; listingLabel?: string }>();
  if (!listingId) return <Redirect href="/homes/inspection-trust" />;
  return <Redirect href={{ pathname: "/homes/inspection-trust/request", params: { listingId, ...(listingLabel ? { listingLabel } : {}) } }} />;
}
