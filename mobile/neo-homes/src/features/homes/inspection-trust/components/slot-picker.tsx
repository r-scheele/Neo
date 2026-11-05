import { View } from "react-native";

import { Icon, PressableScale, Text } from "@/components/ui";

import { formatSlotTime } from "../state";
import type { InspectionSlot } from "../types";

/** The times an agent is open. The guest picks one. */
export function SlotPicker({
  slots,
  selectedSlotId,
  onSelect,
  emptyMessage = "No open times right now. Ask for an inspection without a time and Homes will look for one.",
}: {
  slots: InspectionSlot[];
  selectedSlotId?: string;
  onSelect?: (slot: InspectionSlot) => void;
  emptyMessage?: string;
}) {
  if (slots.length === 0) {
    return (
      <View className="rounded-lg bg-surface-muted p-4">
        <Text variant="caption" tone="muted">
          {emptyMessage}
        </Text>
      </View>
    );
  }

  return (
    <View className="gap-2">
      {slots.map((slot) => {
        const selected = slot.id === selectedSlotId;
        return (
          <PressableScale
            key={slot.id}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            accessibilityLabel={`${formatSlotTime(slot.startsAt)} to ${formatSlotTime(slot.endsAt)}`}
            onPress={() => onSelect?.(slot)}
            transitionProperty={["opacity"]}
            className={`flex-row items-center justify-between rounded-lg border px-4 py-3 ${selected ? "border-primary bg-primary-soft" : "border-border bg-surface"}`}
          >
            <View className="flex-row items-center gap-3">
              <Icon name="calendar" size={20} tone={selected ? "ink" : "muted"} />
              <View>
                <Text variant="label">{formatSlotTime(slot.startsAt)}</Text>
                <Text variant="footnote" tone="muted">
                  {`Until ${formatSlotTime(slot.endsAt)}`}
                </Text>
              </View>
            </View>
            {selected ? <Icon name="success" size={20} tone="success" /> : null}
          </PressableScale>
        );
      })}
    </View>
  );
}
