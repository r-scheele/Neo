import { View } from "react-native";

import { IconTile } from "@/components/homes/handoff";
import { Text } from "@/components/ui";
import type { HomesDeviceNotification, HomesNotificationKind } from "@/features/homes/privacy-notifications/types";
import { formatRelativeTime } from "@/features/homes/search-flow/format";

import { PrivacyRow } from "./ui";

const KIND: Record<HomesNotificationKind, { label: string; icon: "home" | "arrowUpRight" | "people" }> = {
  inspection_opportunity: { label: "Inspection opportunities", icon: "home" },
  match_alert: { label: "Matches", icon: "home" },
  interest_request: { label: "Interests", icon: "arrowUpRight" },
  connection_update: { label: "Introductions", icon: "people" },
};

export function notificationKindLabel(kind: HomesNotificationKind): string {
  return KIND[kind].label;
}

/** One alert row: kind, headline, time and the unread dot. */
export function NotificationRow({
  notification,
  first,
  onPress,
}: {
  notification: HomesDeviceNotification;
  first: boolean;
  onPress: () => void;
}) {
  const kind = KIND[notification.kind];
  return (
    <PrivacyRow
      first={first}
      onPress={onPress}
      leading={<IconTile icon={kind.icon} variant={notification.readAt ? "muted" : "lavender"} />}
      title={kind.label}
      subtitle={notification.title}
      trailing={
        <View className="items-end gap-1.5">
          <Text variant="footnote" tone="muted" className="tabular-nums">
            {formatRelativeTime(notification.createdAt)}
          </Text>
          {notification.readAt ? null : <View className="size-2 rounded-full bg-accent" />}
        </View>
      }
    />
  );
}
