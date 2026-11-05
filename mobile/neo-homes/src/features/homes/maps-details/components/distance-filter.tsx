import { Pressable, View } from "react-native";

import { Icon } from "@/components/ui/icon";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Text } from "@/components/ui/text";

import { homesTravelModeLabel } from "../format";
import type { HomesTravelMode } from "../types";

const MODES: HomesTravelMode[] = ["driving", "walking", "transit"];
const DISTANCE_STEPS = [2, 5, 10, 15, 25, 40, 60];

/**
 * The distance filter.
 *
 * The limit is a straight-line limit, which is how Homes matches on distance.
 * A travel time is a separate choice and always needs a travel mode, because
 * the number only means something once the way of travelling is fixed.
 */
export function HomesDistanceFilter({
  travelMode,
  onTravelModeChange,
  maxDistanceKm,
  onMaxDistanceChange,
  desiredTravelMinutes,
  onDesiredTravelMinutesChange,
  supportedTravelModes,
  className,
}: {
  travelMode: HomesTravelMode | null;
  onTravelModeChange: (mode: HomesTravelMode) => void;
  maxDistanceKm: number | null;
  onMaxDistanceChange: (value: number | null) => void;
  desiredTravelMinutes?: number | null;
  onDesiredTravelMinutesChange?: (value: number | null) => void;
  supportedTravelModes?: HomesTravelMode[];
  className?: string;
}) {
  const available = supportedTravelModes?.length ? supportedTravelModes : MODES;
  return (
    <View className={`gap-4 ${className ?? ""}`}>
      <View className="gap-2">
        <Text variant="label">How do you travel?</Text>
        <SegmentedControl
          options={available.map((mode) => ({ value: mode, label: homesTravelModeLabel(mode) }))}
          value={travelMode ?? available[0]!}
          onChange={onTravelModeChange}
        />
        {supportedTravelModes && !supportedTravelModes.includes("transit") && (
          <Text variant="footnote" tone="muted">
            Public transport times need a travel provider that publishes schedules, so transit is not available in this deployment.
          </Text>
        )}
      </View>

      <View className="gap-2">
        <Text variant="label">Maximum distance</Text>
        <View className="flex-row flex-wrap gap-2">
          {DISTANCE_STEPS.map((value) => {
            const selected = maxDistanceKm === value;
            return (
              <Pressable
                key={value}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => onMaxDistanceChange(value)}
                className={`rounded-full border px-4 py-2 active:opacity-70 ${selected ? "border-ink bg-ink" : "border-border bg-surface"}`}
              >
                <Text variant="label" tone={selected ? "inverse" : "ink"}>{value} km</Text>
              </Pressable>
            );
          })}
        </View>
        <Text variant="footnote" tone="muted">
          This limit is straight-line distance, the way Homes measures how far a home is from your reference.
        </Text>
      </View>

      {onDesiredTravelMinutesChange && (
        <View className="gap-2">
          <Text variant="label">Travel time you want</Text>
          <View className="flex-row flex-wrap gap-2">
            {[15, 30, 45, 60].map((value) => {
              const selected = desiredTravelMinutes === value;
              return (
                <Pressable
                  key={value}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => onDesiredTravelMinutesChange(value)}
                  className={`rounded-full border px-4 py-2 active:opacity-70 ${selected ? "border-ink bg-ink" : "border-border bg-surface"}`}
                >
                  <Text variant="label" tone={selected ? "inverse" : "ink"}>{value} min</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      )}

      <View className="flex-row items-center gap-2 rounded-2xl bg-surface-muted p-3">
        <Icon name="help" size={16} tone="muted" />
        <Text variant="footnote" tone="muted">
          A travel time is measured by the routing provider for your chosen mode. It is never guessed from straight-line distance.
        </Text>
      </View>
    </View>
  );
}
