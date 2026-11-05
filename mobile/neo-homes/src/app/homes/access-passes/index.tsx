import { StatusBar } from "expo-status-bar";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useRef } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EmptyBlock, IconTile, Pill } from "@/components/homes/handoff";
import { Alert, Icon, IconButton, PressableScale, Skeleton, Text } from "@/components/ui";
import { AccessPassErrorState } from "@/features/homes/access-passes/components/access-pass-error";
import { PASS_HONESTY_NOTE, passStatusLabel } from "@/features/homes/access-passes/format";
import { useAccessPassOverview } from "@/features/homes/access-passes/use-access-passes";

export default function AccessPassesScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { overview, error, retry, refresh, refreshing, refreshError, clearRefreshError } = useAccessPassOverview();
  const firstFocus = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (firstFocus.current) {
        firstFocus.current = false;
        return;
      }
      refresh();
    }, [refresh]),
  );

  const back = () => (router.canGoBack() ? router.back() : router.replace("/more"));
  const expiry = overview?.activePass?.expiresAt
    ?? overview?.activePass?.grants.map((grant) => grant.expiresAt).filter(Boolean).sort().at(-1)
    ?? null;

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView
        contentContainerClassName="px-5 pb-16"
        contentInsetAdjustmentBehavior="never"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      >
        <View className="flex-row items-center justify-between" style={{ paddingTop: insets.top + 8 }}>
          <IconButton icon="chevronLeft" variant="outline" size="nav" accessibilityLabel="Back" onPress={back} />
          <Pressable accessibilityRole="link" hitSlop={10} onPress={() => router.push("/homes/access-passes/history")}>
            <Text variant="label" tone="accent" className="font-jakarta-semibold">
              Pass history
            </Text>
          </Pressable>
        </View>

        <Text tone="muted" className="mt-2">
          Free matching stays free. A pass only makes your own alerts faster.
        </Text>

        {refreshError ? (
          <Alert message="Couldn’t refresh. Showing what you had." tone="danger" onDismiss={clearRefreshError} className="mt-4" />
        ) : null}

        {!overview && !error ? (
          <View className="mt-8 gap-4">
            <Skeleton className="h-56 rounded-lg" />
            <Skeleton className="h-32 rounded-lg" />
          </View>
        ) : error ? (
          <AccessPassErrorState error={error} subject="your passes" onRetry={retry} />
        ) : (
          <>
            {overview?.activePass ? (
              <View className="mt-8 rounded-lg bg-lavender-soft p-5">
                <View className="flex-row items-start justify-between">
                  <IconTile icon="ticket" variant="primary" />
                  <Pill label="Active" tone="success" icon="checkCircle" />
                </View>
                <Text variant="title" className="mt-4">
                  {overview.activePass.benefits[0]?.label
                    ? `${overview.activePass.benefits[0].label === "Instant alerts" ? "24-hour instant alerts" : overview.activePass.benefits[0].label}`
                    : "Your pass is active"}
                </Text>
                {expiry ? (
                  <Text variant="body" className="mt-1">
                    {remaining(expiry)}
                  </Text>
                ) : null}
                <View className="mt-4 border-t border-border/60" />
                <View className="mt-4 gap-3">
                  {overview.activePass.benefits.map((benefit) => (
                    <View key={benefit.code} className="flex-row gap-3">
                      <Icon name="check" size={18} tone="ink" />
                      <Text variant="body" className="flex-1">
                        {benefit.detail}
                      </Text>
                    </View>
                  ))}
                </View>
                <View className="mt-4 border-t border-border/60" />
                <View className="mt-4 flex-row items-center gap-2.5">
                  <Icon name="search" size={20} tone="ink" />
                  <Text variant="body">
                    {overview.capacity.active} of {overview.capacity.allowed} active search
                    {overview.capacity.allowed === 1 ? "" : "es"} running.
                  </Text>
                </View>
              </View>
            ) : (
              <View className="mt-8 rounded-lg bg-surface-muted p-4">
                <View className="flex-row items-center gap-2">
                  <Icon name="sparkles" size={18} tone="ink" />
                  <Text variant="label">No pass is active</Text>
                </View>
                <Text variant="caption" tone="muted" className="mt-2">
                  {overview
                    ? `You can run ${overview.capacity.allowed} active search${overview.capacity.allowed === 1 ? "" : "es"} at a time. Each available pass lists its benefits.`
                    : ""}
                </Text>
              </View>
            )}

            {overview?.openCheckout ? (
              <PressableScale
                accessibilityRole="button"
                accessibilityLabel="Finish your pass purchase"
                onPress={() =>
                  router.push({ pathname: "/homes/access-passes/checkout/[checkoutId]", params: { checkoutId: overview.openCheckout!.id } })
                }
                className="mt-4 flex-row items-center gap-3 rounded-lg bg-info-soft p-4"
              >
                <Icon name="card" size={20} tone="info" />
                <View className="flex-1">
                  <Text variant="label" tone="info">
                    Finish your pass purchase
                  </Text>
                  <Text variant="caption" tone="info" className="mt-0.5">
                    {overview.openCheckout.offerTitle} · {passStatusLabel(overview.openCheckout.status)}
                  </Text>
                </View>
                <Icon name="chevronRight" size={18} tone="info" />
              </PressableScale>
            ) : null}

            <Text variant="title" accessibilityRole="header" className="mt-8">
              Passes on sale
            </Text>

            {overview?.offers.length ? (
              <View className="mt-3 gap-3">
                {overview.offers.map((offer) => (
                  <View key={offer.id} className="rounded-lg border border-border bg-surface p-4">
                    <View className="flex-row items-start gap-3.5">
                      <IconTile icon="ticket" variant="primary" />
                      <View className="min-w-0 flex-1">
                        <Text variant="cardTitle">{offer.title}</Text>
                        <Text variant="caption" tone="muted" className="mt-1">
                          one-off · {offer.durationHours} hours
                        </Text>
                      </View>
                      <Text variant="cardTitle" className="tabular-nums">
                        {formatNaira(offer.amountMinorUnits)}
                      </Text>
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => router.push({ pathname: "/homes/access-passes/[offerId]", params: { offerId: offer.id } })}
                      className="mt-4 h-14 items-center justify-center rounded-full border border-border active:opacity-80"
                    >
                      <Text variant="button">Pass details</Text>
                    </Pressable>
                  </View>
                ))}
              </View>
            ) : (
              <EmptyBlock
                className="mt-10"
                icon="ticket"
                title="No passes are on sale"
                message="Free matching keeps working. Passes will appear here when they are available."
              />
            )}

            <Text variant="footnote" tone="muted" className="mt-6">
              {PASS_HONESTY_NOTE}
            </Text>
          </>
        )}
      </ScrollView>
    </View>
  );
}

function formatNaira(minorUnits: number): string {
  return `₦${Math.round(minorUnits / 100).toLocaleString("en-NG")}`;
}

function remaining(expiresAt: string): string {
  const expiry = new Date(expiresAt);
  if (Number.isNaN(expiry.getTime())) return "";
  const minutes = Math.max(0, Math.round((expiry.getTime() - Date.now()) / 60000));
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  const left = hours > 0 ? `${hours}h ${mins}m left` : `${mins}m left`;
  const until = expiry.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  return `${left} · until ${until}`;
}
