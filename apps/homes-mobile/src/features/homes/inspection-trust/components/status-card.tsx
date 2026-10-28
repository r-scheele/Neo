import { View } from "react-native";

import { Icon, Text, type IconName } from "@/components/ui";

import { requestStatusCopy } from "../state";
import type { InspectionRequestStatus } from "../types";

const TONES = {
  neutral: { surface: "bg-surface-muted" },
  progress: { surface: "bg-info-soft" },
  good: { surface: "bg-success-soft" },
  bad: { surface: "bg-danger-soft" },
} as const;

const ICONS: Record<InspectionRequestStatus, IconName> = {
  pending_assignment: "clock",
  awaiting_confirmation: "clock",
  confirmed: "success",
  in_progress: "clock",
  completed: "policy",
  cancelled: "close",
  expired: "warning",
  disputed: "warning",
};

/** Where the request stands, in one line. */
export function StatusCard({ status }: { status: InspectionRequestStatus }) {
  const copy = requestStatusCopy(status);
  const tone = TONES[copy.tone];
  return (
    <View className={`flex-row items-start gap-3 rounded-xl p-4 ${tone.surface}`}>
      <Icon name={ICONS[status]} size={22} tone={copy.tone === "good" ? "success" : copy.tone === "bad" ? "danger" : copy.tone === "progress" ? "info" : "muted"} />
      <View className="flex-1">
        <Text variant="subtitle" tone={copy.tone === "good" ? "success" : copy.tone === "bad" ? "danger" : copy.tone === "progress" ? "info" : "ink"}>
          {copy.label}
        </Text>
        <Text variant="caption" tone="muted" className="mt-0.5">
          {copy.detail}
        </Text>
      </View>
    </View>
  );
}
