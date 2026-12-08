import { useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";

import { ListGroup, Pill } from "@/components/homes/handoff";
import { Icon, Skeleton, Text } from "@/components/ui";
import { inspectionErrorMessage, useInspectionRequests } from "@/features/homes/inspection-trust/hooks";
import { inspectionDisputeReviewAlert } from "@/features/homes/inspection-trust/state";
import { CenteredEmpty, dateLabel, ErrorBanner, PageHeading, requestPill } from "@/features/homes/trust-flow";
import { useListingLookup } from "@/features/homes/trust-flow/inspection-ui";

/** Every inspection this guest has asked for, with its current state. */
export default function InspectionRequestsScreen() {
  const router = useRouter();
  const lookup = useListingLookup();
  const { data, error, retry, refresh, refreshing, refreshError, clearRefreshError } = useInspectionRequests();

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/inspection-trust" as never);
  };

  const open = (requestId: string, pending = false) => {
    router.push({ pathname: pending ? "/homes/inspection-trust/offers" : "/homes/inspection-trust/status", params: { requestId } });
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="pb-10"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      >
        <PageHeading title="My inspections" onBack={back} />

        {error ? (
          <View className="mt-3 px-5">
            <ErrorBanner message={inspectionErrorMessage(error)} onRetry={retry} />
          </View>
        ) : null}
        {refreshError ? (
          <View className="mt-3 px-5">
            <ErrorBanner message={inspectionErrorMessage(refreshError)} onRetry={clearRefreshError} />
          </View>
        ) : null}

        {!data ? (
          error ? null : (
            <View className="mt-6 overflow-hidden rounded-lg border border-border">
              {[0, 1, 2].map((index) => (
                <View key={index} className={index === 0 ? "flex-row items-center gap-3.5 px-4 py-4" : "flex-row items-center gap-3.5 border-t border-border px-4 py-4"}>
                  <Skeleton className="size-10 rounded-md" />
                  <View className="flex-1">
                    <Skeleton className="h-4 w-2/5 rounded-sm" />
                    <Skeleton className="mt-2 h-3 w-3/5 rounded-sm" />
                    <Skeleton className="mt-2 h-7 w-24 rounded-sm" />
                  </View>
                </View>
              ))}
            </View>
          )
        ) : data.length === 0 ? (
          <View className="mt-16">
            <CenteredEmpty
              icon="calendar"
              title="No inspections yet"
              message="Your inspection requests and assigned visits appear here with their quotes, times and reports."
            />
          </View>
        ) : (
          <View className="mt-6 px-5">
            <ListGroup>
              {data.map((request, index) => {
                const listing = request.listingSummary ?? lookup(request.listingId);
                const title = listing
                  ? [listing.apartmentType, listing.areaLabel].filter(Boolean).join(" · ")
                  : "Apartment listing";
                const review = inspectionDisputeReviewAlert(request);
                const pill = review ? { label: review.title, tone: review.tone } : requestPill(request.status);
                return (
                  <View key={request.id}>
                    <View className={index === 0 ? "" : "border-t border-border"}>
                      <PressableRow
                        title={title}
                        meta={`${dateLabel(request.createdAt)} · ${request.agentId ? "Inspection agent" : "Finding an agent"}`}
                        statusLabel={pill.label}
                        statusTone={pill.tone}
                        onPress={() => open(request.id, request.status === "pending_assignment")}
                      />
                    </View>
                  </View>
                );
              })}
            </ListGroup>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

function PressableRow({
  title,
  meta,
  statusLabel,
  statusTone,
  onPress,
}: {
  title: string;
  meta: string;
  statusLabel: string;
  statusTone: "success" | "danger" | "info" | "neutral" | "attention" | "promo";
  onPress: () => void;
}) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} className="flex-row items-center gap-3.5 px-4 py-3 active:bg-surface-muted">
      <View className="size-10 items-center justify-center rounded-md bg-lavender-soft">
        <Icon name="calendar" size={22} tone="accent" />
      </View>
      <View className="min-w-0 flex-1">
        <Text variant="label" className="font-jakarta-semibold" numberOfLines={2}>
          {title}
        </Text>
        <Text variant="footnote" tone="muted" className="mt-0.5">
          {meta}
        </Text>
        <View className="mt-1.5">
          <Pill label={statusLabel} tone={statusTone} icon={statusTone === "success" ? "checkCircle" : "clock"} />
        </View>
      </View>
      <Icon name="chevronRight" size={20} tone="subtle" />
    </Pressable>
  );
}
