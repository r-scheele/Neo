import { Pressable, View } from "react-native";

import { Icon, Text } from "@/components/ui";

import { formatPassDate, formatPassDuration, formatPassPrice, passStatusLabel, passStatusStyle } from "../format";
import type { AccessPassCheckout } from "../types";

/** One purchase in the participant's access history. */
export function HistoryRow({ checkout, onPress }: { checkout: AccessPassCheckout; onPress: () => void }) {
  const status = passStatusStyle(checkout.status);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${checkout.offerTitle}, ${passStatusLabel(checkout.status)}`}
      onPress={onPress}
      className="rounded-lg border border-border bg-surface p-4 active:opacity-80"
    >
      <View className="flex-row items-start justify-between gap-3">
        <View className="flex-1">
          <Text variant="label" numberOfLines={1}>
            {checkout.offerTitle}
          </Text>
          <Text variant="caption" tone="muted" className="mt-1">
            {formatPassDate(checkout.paidAt ?? checkout.createdAt)} ·{" "}
            {formatPassDuration(checkout.durationHours)}
          </Text>
        </View>
        <View className="items-end gap-2">
          <Text variant="label">{formatPassPrice(checkout.amountMinorUnits, checkout.currency)}</Text>
          <View className={`rounded-full px-3 py-1 ${status.container}`}>
            <Text variant="footnote" tone={status.tone}>
              {passStatusLabel(checkout.status)}
            </Text>
          </View>
        </View>
      </View>
      <View className="mt-3 flex-row items-center gap-1.5">
        <Text variant="caption" tone="muted">
          {checkout.benefits.length} benefit{checkout.benefits.length === 1 ? "" : "s"}
        </Text>
        <Icon name="chevronRight" size={14} tone="subtle" />
      </View>
    </Pressable>
  );
}
