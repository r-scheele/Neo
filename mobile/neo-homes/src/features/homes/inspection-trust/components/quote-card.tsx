import { View } from "react-native";

import { Icon, Text } from "@/components/ui";

import { formatSlotTime, formatNaira } from "../state";
import type { InspectionQuote } from "../types";

/**
 * What the guest reads before confirming: the scope, the fee, the
 * cancellation rule and how long the quote holds.
 */
export function QuoteCard({ quote }: { quote: InspectionQuote }) {
  return (
    <View className="rounded-xl bg-lavender-soft p-4">
      <Text variant="subtitle">The quote</Text>
      <Text variant="body" className="mt-2">
        {quote.scope}
      </Text>

      <View className="mt-3 gap-2">
        <View className="flex-row items-center justify-between">
          <Text variant="caption" tone="muted">
            Inspection fee
          </Text>
          <Text variant="caption">{formatNaira(quote.feeMinorUnits)}</Text>
        </View>
        <View className="flex-row items-center justify-between">
          <Text variant="caption" tone="muted">
            Free cancellation until
          </Text>
          <Text variant="caption">{`${quote.cancellationWindowHours} hours before`}</Text>
        </View>
        <View className="flex-row items-center justify-between">
          <Text variant="caption" tone="muted">
            Fee after that
          </Text>
          <Text variant="caption">{formatNaira(quote.cancellationFeeMinorUnits)}</Text>
        </View>
        {quote.expiresAt ? (
          <View className="flex-row items-center justify-between">
            <Text variant="caption" tone="muted">
              Quote holds until
            </Text>
            <Text variant="caption">{formatSlotTime(quote.expiresAt)}</Text>
          </View>
        ) : null}
      </View>

      <View className="mt-3 flex-row items-center gap-2">
        <Icon name="card" size={16} tone="accent" />
        <Text variant="footnote" tone="muted" className="flex-1">
          {"This screen records the booking and quoted fee. It does not collect a payment."}
        </Text>
      </View>
    </View>
  );
}
