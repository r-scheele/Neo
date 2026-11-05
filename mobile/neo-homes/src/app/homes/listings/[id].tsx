import { useLocalSearchParams, useRouter } from "expo-router";
import { View } from "react-native";
import { Button } from "@/components/ui";

import { PublishedView } from "@/features/homes/listings-flow";

// One owned listing. Drafts and reviews branch to the draft summary once the
// record loads; published, expired, rejected and withdrawn listings render the
// published detail with its withdrawal sheet.
export default function ListingDetail() {
  const router = useRouter();
  const params = useLocalSearchParams<{ id?: string; listing?: string }>();
  const listingId =
    typeof params.id === "string" && params.id
      ? params.id
      : typeof params.listing === "string"
        ? params.listing
        : undefined;
  return <View className="flex-1 bg-surface"><PublishedView listingId={listingId} />
    {listingId && <View className="px-5 pb-5"><Button title="Mover thank-you eligibility" variant="secondary" onPress={() => router.push(`/homes/mover-eligibility?listingId=${encodeURIComponent(listingId)}` as never)} /></View>}
    {listingId && <View className="px-5 pb-5"><Button title="View thank-you status" variant="secondary" onPress={() => router.push("/homes/mover-thank-you" as never)} /></View>}
  </View>;
}
