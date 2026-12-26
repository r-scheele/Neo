import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { FlatList, RefreshControl, View } from "react-native";

import { EmptyBlock, ListGroup } from "@/components/homes/handoff";
import { Skeleton, Text } from "@/components/ui";
import { startDraft } from "@/features/homes/listings/api";
import { useMyListings } from "@/features/homes/listings/use-homes-listings";
import { ListingRow } from "@/features/homes/listings-flow/components/listing-row";
import { CONNECTION_MESSAGE, FlowAlert, FlowButton, flowErrorMessage } from "@/features/homes/listings-flow/components/bits";
import { stepNumber } from "@/features/homes/listings-flow";
import type { HomesListingSummary } from "@/features/homes/listings/types";
import { cn } from "@/lib/cn";

// "My listings": the drafts, published listings and withdrawn or expired
// listings this account owns. Nothing here belongs to another lister.
export default function MyListings() {
  const router = useRouter();
  const { data, loading, refreshing, error, refreshError, refresh } = useMyListings();
  const [starting, setStarting] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [errorDismissed, setErrorDismissed] = useState(false);

  const beginListing = useCallback(async () => {
    setStarting(true);
    setNotice(undefined);
    try {
      const { draft } = await startDraft();
      router.push(`/homes/listings/setup-${stepNumber(draft.nextStep.id)}?listing=${draft.id}` as never);
    } catch (cause) {
      setNotice(flowErrorMessage(cause, "We couldn't start your listing. Try again in a moment."));
    } finally {
      setStarting(false);
    }
  }, [router]);

  const openListing = (listing: HomesListingSummary) => {
    if (listing.status === "draft" || listing.status === "review") {
      router.push(`/homes/listings/draft?listing=${listing.id}` as never);
      return;
    }
    router.push(`/homes/listings/${listing.id}` as never);
  };

  const rows = useMemo(
    () => (loading || !data ? [] : [...data].sort((a, b) => listingRank(a.status) - listingRank(b.status))),
    [data, loading],
  );
  const empty = !loading && !error && (!data || data.length === 0);
  const showPrimary = !empty;
  const banner = notice
    ? { message: notice, action: undefined, dismiss: () => setNotice(undefined) }
    : error
      ? {
          message: CONNECTION_MESSAGE,
          action: { label: "Try again", onPress: () => void refresh() },
          dismiss: () => setErrorDismissed(true),
        }
      : refreshError
        ? {
            message: flowErrorMessage(refreshError, CONNECTION_MESSAGE),
            action: undefined,
            dismiss: () => void refresh(),
          }
        : undefined;

  return (
    <FlatList
      className="flex-1 bg-surface"
      contentContainerClassName="px-5 pt-16 pb-28"
      contentInsetAdjustmentBehavior="automatic"
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      ListHeaderComponent={
        <>
          <StatusBar style="dark" />

          {banner && !(error && errorDismissed) ? (
            <View className="mb-4">
              <FlowAlert
                tone="danger"
                message={banner.message}
                action={banner.action}
                onDismiss={banner.dismiss}
              />
            </View>
          ) : null}

          <Text tone="muted" className="mt-2">
            Drafts stay private. Published homes can be withdrawn at any time.
          </Text>

          {showPrimary ? (
            <View className="mt-5">
              <FlowButton title="List an apartment" icon="plus" loading={starting} onPress={() => void beginListing()} />
            </View>
          ) : null}
        </>
      }
      data={rows}
      keyExtractor={(listing) => listing.id}
      windowSize={5}
      // On by default on Android, where it can leave rows blank after a fast scroll.
      removeClippedSubviews={false}
      renderItem={({ item, index }) => (
        <View
          className={cn(
            "overflow-hidden border-x border-border bg-surface",
            // Rows overlap by a pixel, or Android leaves a gap in the side border where some rows meet.
            index === 0 ? "mt-8 rounded-t-lg border-t" : "android:-mt-px",
            index === rows.length - 1 && "rounded-b-lg border-b",
          )}
        >
          <ListingRow listing={item} first={index === 0} onPress={() => openListing(item)} />
        </View>
      )}
      ListEmptyComponent={
        loading ? (
          <View className="mt-8">
            <ListGroup>
              {[0, 1, 2, 3].map((index) => (
                <View key={index} className={index === 0 ? "flex-row gap-3.5 px-4 py-3.5" : "flex-row gap-3.5 border-t border-border px-4 py-3.5"}>
                  <Skeleton className="size-14 rounded-md" />
                  <View className="flex-1">
                    <Skeleton className="h-7 w-24 rounded-sm" />
                    <Skeleton className="mt-2 h-4 w-3/5 rounded-sm" />
                    <Skeleton className="mt-2 h-3 w-2/5 rounded-sm" />
                  </View>
                </View>
              ))}
            </ListGroup>
          </View>
        ) : empty ? (
          <EmptyBlock
            className="mt-16"
            icon="home"
            title="No listings yet"
            message="List the apartment you are moving out of, or one you represent as an agent. You can stop and finish later."
            action={{ title: "List an apartment", onPress: () => void beginListing(), icon: "plus" }}
          />
        ) : null
      }
    />
  );
}

const LISTING_RANK: Record<string, number> = {
  draft: 0,
  review: 1,
  published: 2,
  withdrawn: 3,
  expired: 4,
  rejected: 5,
};

function listingRank(status: string): number {
  return LISTING_RANK[status] ?? 6;
}
