import { useState } from "react";
import { Pressable, View } from "react-native";

import { Text } from "@/components/ui";
import { sortLabels, type SortOption } from "@/lib/search/query";

import { SortLabel } from "./sort-label";

const options = Object.keys(sortLabels) as SortOption[];

export function SortMenu({ value, onChange }: { value: SortOption; onChange: (value: SortOption) => void }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <View className="relative z-20">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Sort by ${sortLabels[value]}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((open) => !open)}
      >
        <SortLabel value={value} />
      </Pressable>
      {expanded && (
        <View className="absolute right-0 top-9 w-56 rounded-lg border border-border bg-surface p-1 shadow-lg" accessibilityRole="menu">
          {options.map((option) => (
            <Pressable
              key={option}
              accessibilityRole="menuitem"
              accessibilityState={{ selected: option === value }}
              onPress={() => {
                setExpanded(false);
                if (option !== value) onChange(option);
              }}
              className="rounded-md px-3 py-2 hover:bg-surface-muted"
            >
              <Text variant="label">{sortLabels[option]}</Text>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}
