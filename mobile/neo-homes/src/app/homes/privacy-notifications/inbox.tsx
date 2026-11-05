import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { RefreshControl, ScrollView, View } from "react-native";

import { Skeleton, Text } from "@/components/ui";
import { useHomesNotificationInbox } from "@/features/homes/privacy-notifications/hooks";
import type { HomesDeviceNotification } from "@/features/homes/privacy-notifications/types";
import { NotificationRow } from "@/features/homes/privacy-flow/notification-row";
import {
  EmptyPanel,
  NavBack,
  Notice,
  PageHeading,
  RowGroup,
} from "@/features/homes/privacy-flow/ui";

function isToday(value: string): boolean {
  const date = new Date(value);
  const now = new Date();
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}

function GroupLabel({ children }: { children: string }) {
  return (
    <Text variant="caption" tone="muted" className="px-1 font-jakarta-semibold">
      {children}
    </Text>
  );
}

/** The alert inbox, grouped into today and earlier. */
export default function HomesAlertsInboxScreen() {
  const router = useRouter();
  const inbox = useHomesNotificationInbox();
  const notifications = inbox.data?.notifications ?? [];
  const today = notifications.filter((notification) => isToday(notification.createdAt));
  const earlier = notifications.filter((notification) => !isToday(notification.createdAt));
  const back = () => (router.canGoBack() ? router.back() : router.replace("/homes/privacy-notifications"));

  const open = (notification: HomesDeviceNotification) => {
    if (!notification.readAt) void inbox.markRead(notification.id);
    router.push({
      pathname: "/homes/privacy-notifications/notification/[id]",
      params: { id: notification.id },
    });
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-2 pb-10"
        refreshControl={<RefreshControl refreshing={inbox.refreshing} onRefresh={() => void inbox.refresh()} />}
      >
        <View className="flex-row">
          <NavBack onPress={back} />
        </View>
        <PageHeading title="Alerts" />

        {inbox.error ? (
          <Notice
            tone="danger"
            message="Neo is not reachable right now. Please try again."
            action={{ label: "Try again", onPress: () => void inbox.refresh() }}
          />
        ) : inbox.refreshError ? (
          <Notice tone="danger" message="Neo is not reachable right now. Please try again." />
        ) : null}

        {inbox.loading ? (
          <View className="gap-6">
            {[0, 1].map((group) => (
              <View key={group} className="gap-3">
                <Skeleton className="h-4 w-16 rounded-sm" />
                <RowGroup>
                  {[0, 1].map((index) => (
                    <View key={index} className={`flex-row items-center gap-3.5 px-4 py-3.5 ${index > 0 ? "border-t border-border" : ""}`}>
                      <Skeleton className="size-11 rounded-lg" />
                      <View className="flex-1 gap-2">
                        <Skeleton className="h-3.5 w-3/5 rounded-sm" />
                        <Skeleton className="h-3 w-2/5 rounded-sm" />
                      </View>
                    </View>
                  ))}
                </RowGroup>
              </View>
            ))}
          </View>
        ) : notifications.length === 0 ? (
          <View className="mt-16">
            <EmptyPanel
              icon="bell"
              title="No alerts yet"
              action={{ title: "Notification settings", onPress: () => router.push("/homes/privacy-notifications/settings" as never) }}
            />
          </View>
        ) : (
          <>
            {today.length > 0 ? (
              <View className="gap-3">
                <GroupLabel>Today</GroupLabel>
                <RowGroup>
                  {today.map((notification, index) => (
                    <NotificationRow key={notification.id} notification={notification} first={index === 0} onPress={() => open(notification)} />
                  ))}
                </RowGroup>
              </View>
            ) : null}
            {earlier.length > 0 ? (
              <View className="gap-3">
                <GroupLabel>Earlier</GroupLabel>
                <RowGroup>
                  {earlier.map((notification, index) => (
                    <NotificationRow key={notification.id} notification={notification} first={index === 0} onPress={() => open(notification)} />
                  ))}
                </RowGroup>
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </View>
  );
}
