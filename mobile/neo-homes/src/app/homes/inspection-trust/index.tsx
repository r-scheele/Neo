import { InspectionLinks } from "@/features/homes/inspection-trust/marketplace";
import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useMemo } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";

import { IconTile, ListGroup } from "@/components/homes/handoff";
import { Button, Icon, Skeleton, Text } from "@/components/ui";
import { useMyListings } from "@/features/homes/listings/use-homes-listings";
import {
  CONNECTION_MESSAGE,
  ErrorBanner,
  FlowButton,
  flowErrorMessage,
  PageHeading,
  PhotoThumb,
  dateLabel,
  listingTitle,
  rentLine,
} from "@/features/homes/trust-flow";

/**
 * The trust entry point: pick one of the account's published listings, then
 * hire an inspection. The handoff labels the photo slots rather than faking a
 * photograph, so the row uses the same marked slot as the rest of the flow.
 */
export default function InspectionTrustScreen() {
  const params = useLocalSearchParams<{ listingId?: string; listingLabel?: string }>();
  const router = useRouter();
  const { data, loading, refreshing, error, refreshError, refresh } = useMyListings();

  const listings = useMemo(() => (data ?? []).filter((listing) => listing.status === "published"), [data]);
  const selected = listings.find((listing) => listing.id === params.listingId) ?? listings[0];

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/home" as never);
  };

  const openAgents = () => {
    if (!selected) return;
    router.push({
      pathname: "/homes/inspection-trust/agents",
      params: { listingId: selected.id, listingLabel: listingTitle(selected) },
    });
  };

  const select = (listingId: string, label: string) => {
    router.setParams({ listingId, listingLabel: label });
  };

  const banner = error
    ? { message: flowErrorMessage(error, CONNECTION_MESSAGE), retry: () => void refresh() }
    : refreshError
      ? { message: flowErrorMessage(refreshError, CONNECTION_MESSAGE), retry: () => void refresh() }
      : null;

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="pb-10"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      >
        <PageHeading title="Listing trust" subtitle="Check the apartment against the listing, with dated photos." onBack={back} />

        <View className="mt-4 px-5">
          <Button title="My inspections" onPress={() => router.push("/homes/inspection-trust/requests")} />
          <Text variant="caption" tone="muted" className="mt-2">Find your requests, assigned visits, quotes and reports.</Text>
        </View>

        <InspectionLinks />

        {banner ? (
          <View className="mt-3 px-5">
            <ErrorBanner message={banner.message} onRetry={banner.retry} />
          </View>
        ) : null}

        {loading ? (
          <View className="mt-8 px-5">
            <Skeleton className="h-5 w-40 rounded-sm" />
            <View className="mt-3 overflow-hidden rounded-lg border border-border">
              {[0, 1].map((index) => (
                <View key={index} className="flex-row items-center gap-3.5 px-4 py-4">
                  <Skeleton className="size-12 rounded-md" />
                  <View className="flex-1">
                    <Skeleton className="h-4 w-3/5 rounded-sm" />
                    <Skeleton className="mt-2 h-3 w-2/5 rounded-sm" />
                    <Skeleton className="mt-2 h-3 w-1/3 rounded-sm" />
                  </View>
                </View>
              ))}
            </View>
          </View>
        ) : listings.length === 0 ? (
          <View className="mt-16 items-center px-5">
            <IconTile icon="clipboard" size={64} variant="lavender" />
            <Text variant="title" accessibilityRole="header" className="mt-6 text-center">
              No listings to inspect yet
            </Text>
            <Text tone="muted" className="mt-3 max-w-[300px] text-center">
              Open a listing from your Homes matches to request an inspection.
            </Text>
            <Button title="See matches" variant="secondary" className="mt-6" onPress={() => router.push("/homes/search-agent/matches")} />
          </View>
        ) : (
          <>
            <View className="mt-8 px-5">
              <Text variant="title" accessibilityRole="header">
                Choose a listing
              </Text>
              <View className="mt-2">
                <ListGroup>
                  {listings.map((listing, index) => {
                    const active = selected?.id === listing.id;
                    return (
                      <Pressable
                        key={listing.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => select(listing.id, listingTitle(listing))}
                        className={
                          index === 0
                            ? "flex-row items-center gap-3.5 px-4 py-3.5 active:bg-surface-muted"
                            : "flex-row items-center gap-3.5 border-t border-border px-4 py-3.5 active:bg-surface-muted"
                        }
                      >
                        <PhotoThumb size={48} />
                        <View className="min-w-0 flex-1">
                          <Text variant="label" className="font-jakarta-semibold" numberOfLines={2}>
                            {listingTitle(listing)}
                          </Text>
                          <Text variant="footnote" tone="muted" className="mt-0.5 tabular-nums">
                            {rentLine(listing)}
                          </Text>
                          <Text variant="footnote" tone="muted" className="mt-0.5">
                            {listing.availabilityDate ? `Available ${dateLabel(listing.availabilityDate)}` : "Availability not set"}
                          </Text>
                        </View>
                        <Icon name="chevronRight" size={20} tone="subtle" />
                      </Pressable>
                    );
                  })}
                </ListGroup>
              </View>
            </View>

            <View className="mt-6 px-5">
              <FlowButton title="Request an inspection and receive offers" variant="secondary" onPress={openAgents} />
            </View>
          </>
        )}

        {!loading && listings.length > 0 ? (
          <View className="mt-6 px-5">
            <Text variant="caption" tone="muted">
              An inspection is not a verification on its own, and it never costs you money before you confirm the quote.
            </Text>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}
