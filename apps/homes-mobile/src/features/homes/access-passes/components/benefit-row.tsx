import { View } from "react-native";

import { Icon, Text } from "@/components/ui";

import { passBenefitIcons } from "../format";
import type { AccessPassBenefit } from "../types";

/**
 * One benefit, with the effect the backend actually applies. The wording comes
 * from the server, so the app and the backend can never describe a pass
 * differently.
 */
export function BenefitRow({ benefit, compact = false }: { benefit: AccessPassBenefit; compact?: boolean }) {
  return (
    <View className="flex-row items-start gap-3">
      <View className="size-9 items-center justify-center rounded-md bg-surface-muted">
        <Icon name={passBenefitIcons[benefit.code]} size={18} tone="ink" />
      </View>
      <View className="flex-1">
        <Text variant="label">{benefit.label}</Text>
        {compact ? null : (
          <Text variant="caption" tone="muted" className="mt-0.5">
            {benefit.detail}
          </Text>
        )}
      </View>
    </View>
  );
}
