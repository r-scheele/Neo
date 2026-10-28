import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useMemo } from "react";
import { RefreshControl, ScrollView, View } from "react-native";

import { Pill } from "@/components/homes/handoff";
import { Icon, Skeleton, Text } from "@/components/ui";
import { inspectionErrorMessage, useInspectionAgents } from "@/features/homes/inspection-trust/hooks";
import { sortAgents } from "@/features/homes/inspection-trust/state";
import { CenteredEmpty, ErrorBanner, FlowButton, naira, PageHeading } from "@/features/homes/trust-flow";
import { FactRows, useListingLookup } from "@/features/homes/trust-flow/inspection-ui";

/**
 * The inspection agents that cover a listing. Each card shows only what the
 * agent records carry: coverage, fee, completed inspections and open times.
 */
const APPROVAL_NOW = Date.now();

export default function InspectionAgentsScreen() {
  const params = useLocalSearchParams<{ listingId?: string; listingLabel?: string }>();
  const router = useRouter();
  const listing = useListingLookup()(params.listingId);
  const label = params.listingLabel ?? listing?.areaLabel ?? undefined;
  const { data, error, retry, refresh, refreshing, refreshError, clearRefreshError } = useInspectionAgents(params.listingId);

  const agents = useMemo(() => sortAgents(data?.agents ?? []), [data]);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/inspection-trust" as never);
  };

  const choose = (agentId?: string) => {
    router.push({
      pathname: "/homes/inspection-trust/request",
      params: { listingId: params.listingId, listingLabel: label, ...(agentId ? { agentId } : {}) },
    });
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
        <PageHeading title="Inspection agents" subtitle={label} onBack={back} />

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

        {!data && params.listingId ? (
          error ? null : (
            <View className="mt-6 gap-3 px-5">
              {[0, 1].map((index) => (
                <View key={index} className="rounded-lg border border-border p-4">
                  <View className="flex-row items-center gap-3.5">
                    <Skeleton className="size-12 rounded-full" />
                    <View className="flex-1">
                      <Skeleton className="h-4 w-2/5 rounded-sm" />
                      <Skeleton className="mt-2 h-3 w-3/5 rounded-sm" />
                    </View>
                  </View>
                  <Skeleton className="mt-4 h-16 w-full rounded-md" />
                  <Skeleton className="mt-3 h-11 w-full rounded-full" />
                </View>
              ))}
            </View>
          )
        ) : agents.length === 0 ? (
          <View className="mt-16">
            <CenteredEmpty
              className="mt-16"
              icon="searchOff"
              title="No agent covers this area right now."
              message="Ask Homes to find one and the request stays open until someone takes it."
              action={{ title: "Ask Homes to find an agent", onPress: () => choose(undefined) }}
            />
          </View>
        ) : (
          <View className="mt-6 gap-3 px-5">
            {agents.map((agent) => {
              const verified = new Date(agent.approvalExpiresAt).getTime() > APPROVAL_NOW;
              return (
                <View key={agent.id} className="gap-3 rounded-lg border border-border bg-surface p-4">
                  <View className="flex-row items-start gap-3.5">
                    <View className="size-12 items-center justify-center rounded-full bg-lavender-soft">
                      <Icon name="person" size={22} tone="ink" />
                    </View>
                    <View className="min-w-0 flex-1">
                      <Text variant="cardTitle" numberOfLines={2}>
                        {agent.displayName}
                      </Text>
                      <Text variant="caption" tone="muted" className="mt-1">
                        {`${agent.city} · ${agent.serviceArea}`}
                      </Text>
                      {verified ? (
                        <View className="mt-2">
                          <Pill label="Verified by Neo" tone="success" icon="checkCircle" />
                        </View>
                      ) : null}
                    </View>
                  </View>

                  <FactRows
                    rows={[
                      { label: "Completed inspections", value: String(agent.rating.count) },
                      {
                        label: "Fee",
                        value: `${naira(agent.inspectionFeeMinorUnits)} ${agent.feeCadence === "per_visit" ? "per visit" : "per inspection"}`,
                      },
                      {
                        label: "Next availability",
                        value: agent.openSlotCount === 0 ? "No open times" : `${agent.openSlotCount} open time${agent.openSlotCount === 1 ? "" : "s"}`,
                      },
                    ]}
                  />

                  <FlowButton title="Choose agent" variant="secondary" size="sm" onPress={() => choose(agent.id)} />
                </View>
              );
            })}
          </View>
        )}
      </ScrollView>
    </View>
  );
}
