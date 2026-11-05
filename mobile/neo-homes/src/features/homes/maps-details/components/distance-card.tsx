import { View } from "react-native";

import { Icon } from "@/components/ui/icon";
import { Text } from "@/components/ui/text";
import { SegmentedControl } from "@/components/ui/segmented-control";

import {
  homesFormatDistanceKm,
  homesFormatDuration,
  homesFormatObservedAt,
  homesRouteSummary,
  homesTravelModeLabel,
} from "../format";
import type { HomesDistanceComparisonSummary, HomesTravelMode } from "../types";

const MODE_ORDER: HomesTravelMode[] = ["driving", "walking", "transit"];

/**
 * The distance card.
 *
 * It keeps the straight-line measurement and the provider route apart, in
 * their own labelled blocks, so a route distance is never read as a
 * straight-line one and vice versa.
 */
export function HomesDistanceCard({
  comparison,
  activeTravelMode,
  onChangeTravelMode,
  className,
}: {
  comparison: HomesDistanceComparisonSummary;
  activeTravelMode?: HomesTravelMode;
  onChangeTravelMode?: (mode: HomesTravelMode) => void;
  className?: string;
}) {
  const mode = activeTravelMode ?? comparison.activeTravelMode;
  const estimate = comparison.routesByMode[mode];
  return (
    <View className={`gap-3 rounded-3xl border border-border bg-surface p-4 ${className ?? ""}`}>
      <View className="gap-2">
        <Text variant="title">Distance</Text>
        {onChangeTravelMode && (
          <SegmentedControl
            options={MODE_ORDER.map((value) => ({ value, label: homesTravelModeLabel(value) }))}
            value={mode}
            onChange={onChangeTravelMode}

          />
        )}
      </View>

      <View className="gap-1 rounded-2xl bg-surface-muted p-3">
        <View className="flex-row items-center gap-2">
          <Icon name="map" size={16} tone="muted" />
          <Text variant="label" tone="muted">{comparison.straightLine.distanceBasis === "public_area" ? "Straight-line to public area" : "Straight-line to property"}</Text>
        </View>
        <Text variant="heading">{homesFormatDistanceKm(comparison.straightLine.distanceKm)}</Text>
        <Text variant="footnote" tone="muted">{comparison.straightLine.explanation}</Text>
        {comparison.straightLine.maxDistanceKm !== null && comparison.straightLine.withinSearchLimit !== null && (
          <Text variant="footnote" tone={comparison.straightLine.withinSearchLimit ? "success" : "danger"}>
            {comparison.straightLine.withinSearchLimit
              ? `Inside your ${comparison.straightLine.maxDistanceKm} km limit.`
              : `Outside your ${comparison.straightLine.maxDistanceKm} km limit.`}
          </Text>
        )}
      </View>

      <View className="gap-1 rounded-2xl border border-border p-3">
        <View className="flex-row items-center gap-2">
          <Icon name="arrowUpRight" size={16} tone="ink" />
          <Text variant="label">{homesTravelModeLabel(mode)} route {estimate.distanceBasis === "public_area" ? "to public area" : "to property"}</Text>
        </View>
        <Text variant="heading">
          {estimate.status === "ok" ? homesFormatDistanceKm(estimate.routeDistanceKm) : "Unavailable"}
        </Text>
        <Text variant="footnote" tone="muted">{homesRouteSummary(estimate)}</Text>
        {estimate.status === "ok" && (
          <>
            <Text variant="footnote" tone="muted">{homesFormatDuration(estimate.durationMinutes)} estimated</Text>
            <Text variant="footnote" tone="muted">{estimate.attribution}</Text>
            <Text variant="footnote" tone="subtle">{homesFormatObservedAt(estimate.observedAt)}</Text>
          </>
        )}
      </View>

      {MODE_ORDER.filter((value) => value !== mode).map((value) => {
        const other = comparison.routesByMode[value];
        return (
          <View key={value} className="flex-row items-center justify-between border-t border-border pt-2">
            <Text variant="label" tone="muted">{homesTravelModeLabel(value)}</Text>
            <Text variant="label" tone={other.status === "ok" ? "ink" : "subtle"}>
              {other.status === "ok" ? homesFormatDistanceKm(other.routeDistanceKm) : "Not available"}
            </Text>
          </View>
        );
      })}
    </View>
  );
}
