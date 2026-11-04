import { ListingCosts } from "@/features/homes/rental-costs/cost-breakdown";
import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ListGroup, ListRow, PhotoSlot, Pill } from "@/components/homes/handoff";
import { LoadError } from "@/components/load-error";
import { Icon, Skeleton, Text } from "@/components/ui";
import { withdrawListing } from "@/features/homes/listings/api";
import type { HomesListingDraft } from "@/features/homes/listings/types";
import { useListingDraft } from "@/features/homes/listings/use-homes-listings";

import {
  availabilitySentence,
  listingTitle,
  mediaCountLabel,
  rentAmount,
  rentPeriodLabel,
  statusIcon,
  statusLabel,
  statusTone,
} from "../format";
import { CONNECTION_MESSAGE, FlowAlert, FlowButton, FlowIcon, FlowSheet, flowErrorMessage, Photo, ScreenFooter } from "./bits";
import { DraftView } from "./draft-view";

/**
 * One published (or expired, rejected, withdrawn) listing detail. The hero is
 * the marked photo slot the handoff uses, and withdrawal is confirmed in a
 * sheet before anything changes.
 */
export function PublishedView({ listingId }: { listingId?: string }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { data: listing, loading, error, refresh, refreshError, apply } = useListingDraft(listingId);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [withdrawOpen, setWithdrawOpen] = useState(false);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/listings" as never);
  };

  const withdraw = async () => {
    if (!listing) return;
    setSaving(true);
    setNotice(undefined);
    try {
      const updated = await withdrawListing(listing.id);
      apply(updated);
      setWithdrawOpen(false);
    } catch (cause) {
      setNotice(flowErrorMessage(cause, "We couldn't withdraw this listing. Try again in a moment."));
    } finally {
      setSaving(false);
    }
  };

  if (loading && !listing) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <Skeleton className="h-61 w-full" />
        <View className="mt-5 px-5">
          <Skeleton className="h-7 w-24 rounded-sm" />
          <Skeleton className="mt-4 h-8 w-52 rounded-md" />
          <Skeleton className="mt-3 h-4 w-64 rounded-sm" />
          <Skeleton className="mt-2 h-4 w-40 rounded-sm" />
        </View>
        <View className="mt-6 gap-4 px-5">
          <Skeleton className="h-16 w-full rounded-lg" />
          <Skeleton className="h-16 w-full rounded-lg" />
        </View>
      </View>
    );
  }

  if (error && !listing) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <View className="px-5 pt-16">
          <FlowAlert tone="danger" message={CONNECTION_MESSAGE} onDismiss={() => void refresh()} />
        </View>
        <LoadError error={error} subject="this listing" onRetry={() => void refresh()} className="mt-10" />
      </View>
    );
  }

  if (!listing) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <View className="px-5 pt-16">
          <Text variant="heading" accessibilityRole="header">
            Listing unavailable
          </Text>
          <Text tone="muted" className="mt-2">
            That listing is not available in your account.
          </Text>
          <FlowButton title="Open my listings" variant="secondary" className="mt-6" onPress={() => router.replace("/homes/listings" as never)} />
        </View>
      </View>
    );
  }

  if (listing.status === "draft" || listing.status === "review") {
    return <DraftView listingId={listing.id} />;
  }

  const live = listing.status === "published";
  const approved = live && listing.media.some((item) => item.status !== "removed");

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style={live ? "light" : "dark"} />
      <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never" contentContainerClassName="pb-6">
        <View className="relative">
          {approved ? (
            <Photo className="h-62 w-full" />
          ) : live ? (
            <PhotoSlot height={248} tag="Photo slot · licensed apartment photo" />
          ) : (
            <View className="h-61 w-full items-center justify-center gap-2 bg-surface-muted">
              <FlowIcon name="photoOff" size={28} tone="ink" />
              <Text variant="caption" tone="muted">
                Photos not approved yet.
              </Text>
            </View>
          )}
          {live ? (
            <View pointerEvents="none" className="absolute left-0 right-0 top-0">
              <View className="h-9 bg-scrim" />
              <View className="h-9 bg-scrim opacity-70" />
              <View className="h-9 bg-scrim opacity-40" />
              <View className="h-9 bg-scrim opacity-15" />
            </View>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            hitSlop={6}
            onPress={back}
            className="absolute left-5 size-11 items-center justify-center rounded-full bg-glass active:opacity-70"
            style={{ top: insets.top + 8 }}
          >
            <Icon name="chevronLeft" size={22} />
          </Pressable>
        </View>

        {refreshError ? (
          <View className="px-5 pt-4">
            <FlowAlert
              tone="danger"
              message={flowErrorMessage(refreshError, CONNECTION_MESSAGE)}
              onDismiss={() => void refresh()}
            />
          </View>
        ) : null}
        {notice ? (
          <View className="px-5 pt-4">
            <FlowAlert tone="warn" message={notice} onDismiss={() => setNotice(undefined)} />
          </View>
        ) : null}
        {listing.status === "rejected" ? (
          <View className="px-5 pt-4">
            <FlowAlert
              tone="danger"
              title="Rejected"
              message={rejectionReason(listing)}
            />
          </View>
        ) : null}

        <View className="mt-5 px-5">
          <Pill label={statusLabel(listing.status)} tone={statusTone(listing.status)} icon={statusIcon(listing.status)} />
          <View className="mt-3 flex-row items-baseline gap-1.5">
            <Text variant="heading" className="tabular-nums">
              {rentAmount(listing.rentMinorUnits)}
            </Text>
            {rentPeriodLabel(listing.rentPeriod) ? (
              <Text variant="caption" tone="muted">
                {rentPeriodLabel(listing.rentPeriod)}
              </Text>
            ) : null}
          </View>
          <Text variant="body" className="mt-2">
            {listingTitle(listing)}
          </Text>
          <Text variant="caption" tone="muted" className="mt-1">
            {availabilitySentence(listing.availabilityDate)}
          </Text>
        </View>

        <View className="mt-5 gap-4 px-5"><ListingCosts listingId={listing.id} /><FlowButton title="Review changed costs" variant="secondary" onPress={() => router.push(`/homes/listings/setup-3?listing=${listing.id}` as never)} /></View>

        <View className="mt-5 px-5">
          <ListGroup>
            <ListRow
              first
              icon="listings"
              title="Media"
              subtitle={mediaCountLabel(listing.media)}
              onPress={() =>
                setNotice(
                  listing.status === "published"
                    ? "Renters see only the media you approved. Withdraw the listing to change it."
                    : "These are the media saved with this listing.",
                )
              }
            />
            <ListRow
              icon="lock"
              title="Private location"
              subtitle={listing.hasExactLocation ? "Private" : "Not pinned"}
              onPress={() =>
                setNotice(
                  listing.hasExactLocation
                    ? "The exact pin is private and is only shared to arrange an inspection."
                    : "No exact pin is saved for this listing.",
                )
              }
            />
          </ListGroup>
        </View>

        {live ? (
          <View className="mt-4 px-5">
            <FlowAlert tone="success" message="Live for matching" />
          </View>
        ) : null}
      </ScrollView>

      <ScreenFooter showNote={false}>
        {live ? (
          <>
            <FlowButton title="Withdraw listing" variant="secondary" onPress={() => setWithdrawOpen(true)} />
            <View className="items-center">
              <FlowButton title="Edit details" variant="text" onPress={() => setNotice("Withdraw this listing before editing its details.")} />
            </View>
          </>
        ) : (
          <View className="items-center">
            <FlowButton
              title="Edit details"
              variant="text"
              onPress={() =>
                setNotice(
                  listing.status === "withdrawn" || listing.status === "expired"
                    ? "This listing can't be edited. Start a new listing to offer the apartment again."
                    : "This listing can't be edited. Review the photos and publish it again.",
                )
              }
            />
          </View>
        )}
      </ScreenFooter>

      <FlowSheet visible={withdrawOpen} title="Withdraw this listing?" onClose={() => setWithdrawOpen(false)}>
        <Text variant="body" tone="muted" className="mt-2">
          It will stop appearing in matches. This cannot be undone.
        </Text>
        <View className="mb-2 mt-6 gap-3">
          <FlowButton title="Withdraw" variant="dangerfill" loading={saving} onPress={() => void withdraw()} />
          <FlowButton title="Keep it live" variant="secondary" disabled={saving} onPress={() => setWithdrawOpen(false)} />
        </View>
      </FlowSheet>
    </View>
  );
}

function rejectionReason(listing: HomesListingDraft): string {
  const rejectedMedia = listing.media.filter((item) => item.status === "rejected").length;
  if (rejectedMedia > 0) {
    return `Some media was not approved (${rejectedMedia} ${rejectedMedia === 1 ? "item" : "items"}). Replace it, then publish again.`;
  }
  return "This listing was not approved. Review the details and photos, then publish it again.";
}
