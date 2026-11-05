import { Pressable, ScrollView, View } from "react-native";

import { Text } from "@/components/ui/text";

import type { HomesAreaCatalogEntry } from "../types";

/**
 * The area picker.
 *
 * The areas are public neighbourhoods. Choosing one never reveals a point, and
 * the map keeps showing an area rather than an address.
 */
export function HomesAreaPicker({
  areas,
  selectedLabel,
  onSelect,
  className,
}: {
  areas: HomesAreaCatalogEntry[];
  selectedLabel?: string | null;
  onSelect: (area: HomesAreaCatalogEntry) => void;
  className?: string;
}) {
  return (
    <View className={`gap-2 ${className ?? ""}`}>
      <Text variant="label">Public areas</Text>
      {areas.length === 0 && <Text variant="footnote" tone="muted">No public areas yet. Place a private pin on the map.</Text>}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} className="gap-2">
        {areas.map((area) => {
          const selected = selectedLabel?.toLowerCase() === area.label.toLowerCase();
          return (
            <Pressable
              key={area.id}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              onPress={() => onSelect(area)}
              className={`rounded-full border px-4 py-2 active:opacity-70 ${selected ? "border-ink bg-ink" : "border-border bg-surface"}`}
            >
              <Text variant="label" tone={selected ? "inverse" : "ink"}>{area.label}</Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}
