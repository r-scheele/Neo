import { View } from "react-native";

import { Icon, Text } from "@/components/ui";

import { formatPassDate, formatPassRemaining } from "../format";
import type { AccessPassActivePass } from "../types";

/**
 * The pass a participant holds right now: what it does and how long it has
 * left. The expiry comes from the grant, not from the app's clock alone.
 */
export function ActivePassCard({ activePass }: { activePass: AccessPassActivePass }) {
  return (
    <View className="rounded-lg bg-ink p-5">
      <View className="flex-row items-center gap-2">
        <Icon name="rosette" size={18} tone="primary" />
        <Text variant="label" tone="inverse">
          Your pass is active
        </Text>
      </View>

      <View className="mt-3 gap-2">
        {activePass.benefits.map((benefit) => (
          <View key={benefit.code} className="flex-row items-center gap-2">
            <Icon name="success" size={16} tone="primary" />
            <Text variant="caption" tone="inverse" className="flex-1">
              {benefit.label}
            </Text>
          </View>
        ))}
      </View>

      <View className="mt-4 border-t border-white/15 pt-3">
        <Text variant="caption" tone="inverse">
          {formatPassRemaining(activePass.expiresAt)}
          {activePass.expiresAt ? ` · until ${formatPassDate(activePass.expiresAt)}` : ""}
        </Text>
      </View>
    </View>
  );
}
