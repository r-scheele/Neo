import { View } from "react-native";

import { Icon } from "@/components/ui/icon";
import { Text } from "@/components/ui/text";

import { homesAmenityCategoryLabel, homesFormatDistanceKm, homesFormatObservedAt } from "../format";
import type { HomesNearbyAmenitiesResult } from "../types";

/**
 * The places near the property.
 *
 * Every entry names the provider it came from, the moment it was observed and
 * the distance that was measured. When the provider had nothing to say, the
 * card says that instead of showing a made-up list.
 */
export function HomesAmenitiesCard({
  amenities,
  className,
}: {
  amenities: HomesNearbyAmenitiesResult;
  className?: string;
}) {
  return (
    <View className={`gap-3 rounded-3xl border border-border bg-surface p-4 ${className ?? ""}`}>
      <View className="flex-row items-center justify-between">
        <Text variant="title">{amenities.distanceBasis === "public_area" ? "Around the public area" : "What is nearby"}</Text>
        <Text variant="footnote" tone="muted">within {amenities.searchRadiusMeters} m</Text>
      </View>

      <Text variant="footnote" tone="muted">{amenities.distanceBasis === "public_area" ? "Distances are from the public area centre. The property pin stays private." : "Distances are straight-line measurements from the property, not walking routes."}</Text>
      {amenities.status === "ok" && amenities.items.length === 0 && (
        <Text variant="body" tone="muted">The provider found no places in this radius yet.</Text>
      )}
      {amenities.status === "empty" && (
        <Text variant="body" tone="muted">The provider found no places in this radius yet.</Text>
      )}
      {amenities.status === "missing_coordinates" && (
        <Text variant="body" tone="muted">{amenities.reason ?? "The property has no recorded point yet."}</Text>
      )}
      {amenities.status === "unavailable" && (
        <Text variant="body" tone="muted">{amenities.reason ?? "No place provider is configured right now."}</Text>
      )}
      {amenities.status === "provider_error" && (
        <Text variant="body" tone="danger">{amenities.reason ?? "The place provider could not answer."}</Text>
      )}

      {amenities.items.map((item) => (
        <View key={item.id} className="flex-row items-center justify-between border-t border-border pt-3">
          <View className="flex-1 pr-3">
            <Text variant="label">{item.name}</Text>
            <Text variant="footnote" tone="muted">{homesAmenityCategoryLabel(item.category)}</Text>
          </View>
          <Text variant="label" tone="ink">{homesFormatDistanceKm(item.observedDistanceKm)}</Text>
        </View>
      ))}

      {amenities.items.length > 0 && (
        <View className="flex-row items-center gap-2 border-t border-border pt-3">
          <Icon name="globe" size={14} tone="subtle" />
          <Text variant="footnote" tone="subtle">{amenities.attribution}</Text>
        </View>
      )}
      <Text variant="footnote" tone="subtle">{homesFormatObservedAt(amenities.observedAt)}</Text>
    </View>
  );
}
