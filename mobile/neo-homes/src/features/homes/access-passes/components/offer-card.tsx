import { Pressable, View } from "react-native";

import { Icon, Text } from "@/components/ui";

import { formatPassDuration, formatPassPrice, passBenefitIcons } from "../format";
import type { AccessPassOffer } from "../types";

/** One pass on sale: what it costs, how long it lasts and what it changes. */
export function OfferCard({ offer, onPress }: { offer: AccessPassOffer; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${offer.title}, ${formatPassPrice(offer.amountMinorUnits, offer.currency)}`}
      onPress={onPress}
      className="rounded-lg border border-border bg-surface p-4 active:opacity-80"
    >
      <View className="flex-row items-start justify-between gap-3">
        <View className="flex-1">
          <Text variant="cardTitle" numberOfLines={2}>
            {offer.title}
          </Text>
          <Text variant="caption" tone="muted" className="mt-1">
            {formatPassDuration(offer.durationHours)}
          </Text>
        </View>
        <View className="items-end">
          <Text variant="cardTitle">{formatPassPrice(offer.amountMinorUnits, offer.currency)}</Text>
          <Text variant="footnote" tone="muted" className="mt-1">
            one-off
          </Text>
        </View>
      </View>

      <Text variant="body" tone="muted" className="mt-3">
        {offer.summary}
      </Text>

      <View className="mt-3 flex-row flex-wrap gap-2">
        {offer.benefits.map((benefit) => (
          <View
            key={benefit.code}
            accessibilityLabel={benefit.label}
            className="flex-row items-center gap-1.5 rounded-full bg-surface-muted px-3 py-1.5"
          >
            <Icon name={passBenefitIcons[benefit.code]} size={14} tone="ink" />
            <Text variant="footnote">{benefit.label}</Text>
          </View>
        ))}
      </View>

      <View className="mt-3 flex-row items-center gap-1.5">
        <Text variant="label">See what it includes</Text>
        <Icon name="chevronRight" size={16} tone="muted" />
      </View>
    </Pressable>
  );
}
