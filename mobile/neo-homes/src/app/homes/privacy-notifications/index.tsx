import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { RefreshControl, ScrollView, View } from "react-native";

import { Skeleton } from "@/components/ui";
import { useHomesNotificationInbox } from "@/features/homes/privacy-notifications/hooks";
import type { HomesDeviceNotification } from "@/features/homes/privacy-notifications/types";
import { NotificationRow } from "@/features/homes/privacy-flow/notification-row";
import {
  EmptyPanel,
  NavBack,
  Notice,
  PageHeading,
  PrivacyRow,
  RowGroup,
  SectionHeading,
} from "@/features/homes/privacy-flow/ui";

const SETTINGS_ROWS = [
  {
    title: "Notification settings",
    description: "Phone alerts and what you get told about",
    icon: "phone" as const,
    route: "/homes/privacy-notifications/settings",
  },
  {
    title: "Match alerts",
    description: "Agree to alerts for each search",
    icon: "bell" as const,
    route: "/homes/privacy-notifications/alerts",
  },
  {
    title: "Privacy and deletion",
    description: "Private locations, your searches and your Homes data",
    icon: "lock" as const,
    route: "/homes/privacy-notifications/privacy",
  },
  {
    title: "Help and guidance",
    description: "How listing, matching, consent and introductions work",
    icon: "help" as const,
    route: "/homes/privacy-notifications/help",
  },
];

/** Alerts and privacy hub: the settings entries, recent alerts and reporting. */
export default function HomesPrivacyNotificationsScreen() {
  const router = useRouter();
  const inbox = useHomesNotificationInbox();
  const notifications = inbox.data?.notifications ?? [];
  const recent = notifications.slice(0, 3);

  const back = () => (router.canGoBack() ? router.back() : router.replace("/more"));

  const openNotification = (notification: HomesDeviceNotification) => {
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
        contentContainerClassName="gap-4 px-5 pb-10"
        refreshControl={<RefreshControl refreshing={inbox.refreshing} onRefresh={() => void inbox.refresh()} />}
      >
        <View className="flex-row">
          <NavBack onPress={back} />
        </View>

        {inbox.error ? (
          <Notice
            tone="danger"
            message="Neo is not reachable right now. Please try again."
            action={{ label: "Try again", onPress: () => void inbox.refresh() }}
          />
        ) : inbox.refreshError ? (
          <Notice tone="danger" message="Neo is not reachable right now. Please try again." />
        ) : null}

        <PageHeading title="Your Homes" />

        <RowGroup>
          {SETTINGS_ROWS.map((row, index) => (
            <PrivacyRow
              key={row.title}
              icon={row.icon}
              title={row.title}
              subtitle={row.description}
              first={index === 0}
              onPress={() => router.push(row.route as never)}
            />
          ))}
        </RowGroup>

        {!inbox.error ? (
        <View className="gap-3">
          <SectionHeading
            title="Recent alerts"
            action={recent.length > 0 ? { label: "See all", onPress: () => router.push("/homes/privacy-notifications/inbox" as never) } : undefined}
          />

          {inbox.loading ? (
            <RowGroup>
              {[0, 1, 2].map((index) => (
                <View key={index} className={`flex-row items-center gap-3.5 px-4 py-3.5 ${index > 0 ? "border-t border-border" : ""}`}>
                  <Skeleton className="size-11 rounded-lg" />
                  <View className="flex-1 gap-2">
                    <Skeleton className="h-3.5 w-3/5 rounded-sm" />
                    <Skeleton className="h-3 w-2/5 rounded-sm" />
                  </View>
                </View>
              ))}
            </RowGroup>
          ) : recent.length === 0 ? (
            <EmptyPanel icon="bell" title="No alerts yet" className="bg-surface-muted" />
          ) : (
            <RowGroup>
              {recent.map((notification, index) => (
                <NotificationRow
                  key={notification.id}
                  notification={notification}
                  first={index === 0}
                  onPress={() => openNotification(notification)}
                />
              ))}
            </RowGroup>
          )}
        </View>
        ) : null}

        <View className="gap-3">
          <SectionHeading title="Something wrong" />
          <RowGroup>
            <PrivacyRow
              icon="warning"
              title="Report an apartment"
              first
              onPress={() => router.push("/homes/privacy-notifications/report" as never)}
            />
          </RowGroup>
        </View>
      </ScrollView>
    </View>
  );
}
