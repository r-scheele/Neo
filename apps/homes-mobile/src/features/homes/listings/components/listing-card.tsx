import { View } from "react-native";

import { Badge, PressableScale, Text } from "@/components/ui";
import { formatRent, listingBadgeTone, listingStatusLabel, relativeSavedLabel } from "@/features/homes/listings/format";
import type { HomesListingSummary } from "@/features/homes/listings/types";



/** One owned listing in "My listings", with its status and its media count. */
export function ListingCard({ listing, onPress }: { listing: HomesListingSummary; onPress: () => void }) {
  const title = listing.apartmentType ?? "Apartment listing";
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${listingStatusLabel(listing.status)}`}
      onPress={onPress}
      className="mt-3 rounded-lg border border-border bg-surface p-4 shadow-card"
    >
      <View className="flex-row items-start justify-between gap-3">
        <Text variant="cardTitle" className="flex-1">
          {title}
        </Text>
        <Badge label={listingStatusLabel(listing.status)} tone={listingBadgeTone[listing.status]} />
      </View>
      <Text variant="caption" tone="muted" className="mt-1">
        {listing.areaLabel ?? "Area not set"}
      </Text>
      <Text variant="subtitle" className="mt-2">
        {formatRent(listing.rentMinorUnits, listing.rentPeriod)}
      </Text>
      <Text variant="footnote" tone="subtle" className="mt-1">
        {relativeSavedLabel(listing.updatedAt)}
        {listing.mediaCount > 0 ? ` · ${listing.mediaCount} media` : ""}
      </Text>
    </PressableScale>
  );
}
