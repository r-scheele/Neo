import { Pressable, View } from "react-native";

import { Pill } from "@/components/homes/handoff";
import { Icon, Text } from "@/components/ui";
import type { HomesListingSummary } from "@/features/homes/listings/types";

import { listingTitle, mediaCountText, relativeUpdatedLabel, rentLabel, statusIcon, statusLabel, statusTone } from "../format";
import { ListingThumb } from "./bits";

/** One owned listing in "My listings": thumb, status pill and the three facts. */
export function ListingRow({
  listing,
  first,
  onPress,
}: {
  listing: HomesListingSummary;
  first?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${listingTitle(listing)}, ${statusLabel(listing.status)}`}
      onPress={onPress}
      className={first ? "active:bg-surface-muted" : "border-t border-border active:bg-surface-muted"}
    >
      <View className="flex-row items-start gap-3.5 px-4 py-3.5">
        <ListingThumb hasMedia={listing.mediaCount > 0} />
        <View className="min-w-0 flex-1">
          <Pill label={statusLabel(listing.status)} tone={statusTone(listing.status)} icon={statusIcon(listing.status)} />
          <Text variant="subtitle" className="mt-2" numberOfLines={2}>
            {listingTitle(listing)}
          </Text>
          <Text variant="caption" tone="muted" className="mt-0.5 tabular-nums">
            {rentLabel(listing.rentMinorUnits, listing.rentPeriod)}
          </Text>
          <Text variant="caption" tone="muted" className="mt-0.5">
            {mediaCountText(listing.mediaCount)} · {relativeUpdatedLabel(listing.updatedAt)}
          </Text>
        </View>
        <View className="self-center">
          <Icon name="chevronRight" size={20} tone="subtle" />
        </View>
      </View>
    </Pressable>
  );
}
