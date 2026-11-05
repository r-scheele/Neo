import { View } from "react-native";

import { Icon, Text, type IconName } from "@/components/ui";

import { formatDate, trustSummaryLines, verificationCopy } from "../state";
import type { ListingTrustSummary } from "../types";

const TONES = {
  neutral: { surface: "bg-surface-muted", icon: "eyeOff" as IconName },
  good: { surface: "bg-success-soft", icon: "rosette" as IconName },
  bad: { surface: "bg-danger-soft", icon: "warning" as IconName },
  progress: { surface: "bg-info-soft", icon: "clock" as IconName },
} as const;

/**
 * The trust picture of a listing.
 *
 * It says what was checked, when and by whom, and never says that anybody
 * did something wrong.
 */
export function TrustCard({ trust }: { trust: ListingTrustSummary }) {
  const copy = verificationCopy(trust.verification.state);
  const tone = TONES[copy.tone];
  const lines = trustSummaryLines(trust);

  return (
    <View className="rounded-xl bg-surface p-4 shadow-card">
      <View className="flex-row items-center gap-3">
        <View className={`size-11 items-center justify-center rounded-full ${tone.surface}`}>
          <Icon name={tone.icon} size={22} tone={copy.tone === "neutral" ? "muted" : copy.tone === "good" ? "success" : copy.tone === "bad" ? "danger" : "info"} />
        </View>
        <View className="flex-1">
          <Text variant="subtitle">{copy.label}</Text>
          <Text variant="caption" tone="muted" className="mt-0.5">
            {copy.detail}
          </Text>
        </View>
      </View>

      <View className="mt-4 gap-2">
        {lines.map((line) => (
          <View key={line.label} className="flex-row items-center justify-between">
            <Text variant="caption" tone="muted">
              {line.label}
            </Text>
            <Text variant="caption">{line.value}</Text>
          </View>
        ))}
      </View>

      {trust.verification.expiresAt ? (
        <Text variant="footnote" tone="subtle" className="mt-3">
          {`Verified against evidence version ${trust.verification.evidenceVersion ?? 1}, valid until ${formatDate(trust.verification.expiresAt)}.`}
        </Text>
      ) : null}
    </View>
  );
}
