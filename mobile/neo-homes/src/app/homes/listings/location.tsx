import { useLocalSearchParams } from "expo-router";

import { LocationView } from "@/features/homes/listings-flow";

// The private pin for one listing. Renters only ever see the public area.
export default function ListingLocation() {
  const params = useLocalSearchParams<{ listing?: string }>();
  const listingId = typeof params.listing === "string" ? params.listing : undefined;
  return <LocationView listingId={listingId} />;
}
