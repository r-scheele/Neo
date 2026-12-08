import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { ScrollView, View } from "react-native";

import { IconTile } from "@/components/homes/handoff";
import { Skeleton, Text } from "@/components/ui";
import { fetchNotificationTarget } from "@/features/homes/privacy-notifications/api";
import { useHomesResource } from "@/features/homes/privacy-notifications/use-resource";
import type { HomesDeviceNotification, HomesNotificationTarget } from "@/features/homes/privacy-notifications/types";
import { notificationKindLabel } from "@/features/homes/privacy-flow/notification-row";
import {
  BottomBar,
  Button,
  EmptyPanel,
  NavBack,
  Notice,
  PageHeading,
} from "@/features/homes/privacy-flow/ui";
import { formatRelativeTime } from "@/features/homes/search-flow/format";

const KIND_ICON: Record<string, "home" | "arrowUpRight" | "people" | "bell"> = {
  match_alert: "home",
  interest_request: "arrowUpRight",
  connection_update: "people",
};

function targetRoute(target: HomesNotificationTarget): { label: string; route: string } | null {
  if (target.targetType === "inspection_request") return { label: "Open inspection opportunity", route: `/homes/inspection-trust/offer?requestId=${encodeURIComponent(target.targetId)}` };
  if (target.targetType === "match") return { label: "Apartment details", route: `/homes/maps-details/apartment/${target.targetId}` };
  if (target.targetType === "interest" || target.targetType === "introduction") return { label: "Open your connections", route: "/homes/connections" };
  if (target.targetType === "search") return { label: "My searches", route: "/homes/search-agent/searches" };
  return null;
}

/** A deep link opens here; the server re-authorized the record before it is shown. */
export default function HomesNotificationTargetScreen() {
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const resource = useHomesResource<{ notification: HomesDeviceNotification; target: HomesNotificationTarget }>(
    `homes:notification-target:${id ?? "none"}`,
    async () => {
      if (!id) throw new Error("Homes notification is not available.");
      return fetchNotificationTarget(id);
    },
  );

  const back = () => (router.canGoBack() ? router.back() : router.replace("/homes/privacy-notifications" as never));
  const target = resource.data?.target;
  const notification = resource.data?.notification;
  const action = target ? targetRoute(target) : null;

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView className="flex-1" contentContainerClassName="gap-6 px-5 pt-2 pb-10">
        <View className="flex-row">
          <NavBack onPress={back} />
        </View>

        {resource.error ? (
          <Notice
            tone="danger"
            message="Neo is not reachable right now. Please try again."
            action={{ label: "Try again", onPress: () => void resource.refresh() }}
          />
        ) : null}

        {resource.loading ? (
          <View className="gap-4 pt-2">
            <Skeleton className="size-11 rounded-md" />
            <Skeleton className="h-4 w-32 rounded-sm" />
            <Skeleton className="h-7 w-4/5 rounded-sm" />
            <Skeleton className="h-4 w-full rounded-sm" />
            <Skeleton className="h-4 w-3/5 rounded-sm" />
          </View>
        ) : resource.error ? null : !target || !notification ? (
          <View className="mt-16">
            <EmptyPanel
              icon="lock"
              title="This alert is not available."
              action={{ title: "Back to alerts", onPress: back }}
            />
          </View>
        ) : (
          <View className="gap-3 pt-1">
            <IconTile icon={KIND_ICON[notification.kind] ?? "bell"} />
            <Text variant="caption" tone="muted" className="mt-1">
              {notificationKindLabel(notification.kind)} · {formatRelativeTime(notification.createdAt)}
            </Text>
            <PageHeading title={target.headline} />
            {target.detail ? <Text variant="body">{target.detail}</Text> : null}
            <Text className="mt-2">
              {target.targetType === "inspection_request" ? "An open request in your covered areas. Exact addresses, renter contacts and private access notes stay private before assignment." : "Only apartments that meet your confirmed search. Exact addresses and contacts stay private."}
            </Text>
            <Text variant="body" tone="muted">
              You are signed in as the person this alert belongs to. The details stay between the two of you until you
              both agree to share more.
            </Text>
          </View>
        )}
      </ScrollView>

      {action && target ? (
        <BottomBar>
          <Button title={action.label} onPress={() => router.push(action.route as never)} />
        </BottomBar>
      ) : null}
    </View>
  );
}
