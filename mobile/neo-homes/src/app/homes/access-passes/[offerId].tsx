import { StatusBar } from "expo-status-bar";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ScrollView, View } from "react-native";

import { useSafeAreaInsets } from "react-native-safe-area-context";

import { IconTile, ListGroup } from "@/components/homes/handoff";
import { Alert, Button, EmptyState, Icon, IconButton, Skeleton, Text } from "@/components/ui";
import { cn } from "@/lib/cn";
import { AccessPassErrorState } from "@/features/homes/access-passes/components/access-pass-error";
import { formatPassDuration, formatPassPrice, PASS_HONESTY_NOTE } from "@/features/homes/access-passes/format";
import { useAccessPassOverview, useStartAccessPassCheckout } from "@/features/homes/access-passes/use-access-passes";

export default function AccessPassOfferScreen() {
  const { offerId } = useLocalSearchParams<{ offerId: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { overview, error, retry } = useAccessPassOverview();
  const { start, working, error: startError, clearError } = useStartAccessPassCheckout();

  const offer = overview?.offers.find((item) => item.id === offerId);

  const buy = async () => {
    if (!offer) return;
    const checkout = await start(offer.id);
    if (!checkout) return;
    router.push({ pathname: "/homes/access-passes/checkout/[checkoutId]", params: { checkoutId: checkout.id } });
  };

  const back = () => (router.canGoBack() ? router.back() : router.replace("/homes/access-passes"));

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />

      {!overview && !error ? (
        <View className="gap-4 px-5 pt-20">
          <Skeleton className="h-8 w-2/3 rounded-md" />
          <Skeleton className="h-56 w-full rounded-lg" />
        </View>
      ) : error ? (
        <AccessPassErrorState error={error} subject="this pass" onRetry={retry} />
      ) : !offer ? (
        <View className="flex-1 justify-center">
          <EmptyState
            icon="pinOff"
            title="This pass isn’t available"
            message="It may have been withdrawn. Free matching keeps working."
            action={{ title: "Back to passes", onPress: () => router.replace("/homes/access-passes") }}
          />
        </View>
      ) : (
        <>
          <ScrollView
            className="flex-1"
            contentContainerClassName="px-5 pb-48"
            contentInsetAdjustmentBehavior="never"
            showsVerticalScrollIndicator={false}
          >
            <View style={{ paddingTop: insets.top + 8 }}>
              <IconButton icon="chevronLeft" variant="outline" size="nav" accessibilityLabel="Back" onPress={back} />
            </View>
            <View className="mt-6 rounded-lg bg-primary-soft p-5">
              <View className="size-11 items-center justify-center rounded-lg bg-surface">
                <Icon name="ticket" size={22} tone="ink" />
              </View>
              <Text variant="title" className="mt-4">
                {offer.title}
              </Text>
              <Text variant="body" className="mt-2">
                {offer.summary}
              </Text>
              <View className="mt-5 flex-row items-end gap-2">
                <Text variant="heading" className="tabular-nums">
                  {formatPassPrice(offer.amountMinorUnits, offer.currency)}
                </Text>
                <Text variant="body" className="pb-1">
                  one-off · {formatPassDuration(offer.durationHours)}
                </Text>
              </View>
            </View>

            <Text variant="title" accessibilityRole="header" className="mt-8">
              What this pass gives you
            </Text>
            <View className="mt-3">
              <ListGroup>
                {offer.benefits.map((benefit, index) => (
                  <View
                    key={benefit.code}
                    className={cn("flex-row items-center gap-4 px-4 py-4", index > 0 && "border-t border-border")}
                  >
                    <IconTile icon={benefitIcon(benefit.code)} />
                    <Text variant="body" className="flex-1">
                      {benefit.detail}
                    </Text>
                  </View>
                ))}
              </ListGroup>
            </View>

            <Text variant="footnote" tone="muted" className="mt-5">
              {PASS_HONESTY_NOTE}
            </Text>
            {startError ? (
              <Alert tone="danger" message={startError.message} onDismiss={clearError} className="mt-4" />
            ) : null}
          </ScrollView>

          <View
            className="absolute inset-x-0 bottom-0 gap-3 border-t border-border bg-surface px-5 pt-4"
            style={{ paddingBottom: insets.bottom + 12 }}
          >
            <Button
              title={`Buy this pass · ${formatPassPrice(offer.amountMinorUnits, offer.currency)}`}
              loading={working}
              onPress={buy}
            />
            <Button title="Back to passes" variant="secondary" onPress={back} />
          </View>
        </>
      )}
    </View>
  );
}

function benefitIcon(code: string): "bell" | "list" | "search" | "sparkles" {
  if (code === "instant_alerts") return "bell";
  if (code === "priority_processing") return "list";
  if (code === "additional_active_searches") return "search";
  return "sparkles";
}
