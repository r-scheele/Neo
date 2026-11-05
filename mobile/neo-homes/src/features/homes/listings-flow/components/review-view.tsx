import { RentalCostBreakdownView } from "@/features/homes/rental-costs/cost-breakdown";
import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { ListGroup, Pill } from "@/components/homes/handoff";
import { LoadError } from "@/components/load-error";
import { Icon, Skeleton, Text } from "@/components/ui";
import { LocalApiError } from "@/lib/local-api";
import { keepListingPrivate, publishListing, stageReview } from "@/features/homes/listings/api";
import type { HomesListingReview } from "@/features/homes/listings/types";
import { useListingDraft } from "@/features/homes/listings/use-homes-listings";

import {
  availabilitySentence,
  isRowComplete,
  listingTitle,
  rentAmount,
  rentPeriodLabel,
  REVIEW_ROWS,
  stepNumber,
  statusIcon,
  statusLabel,
  statusTone,
} from "../format";
import {
  CONNECTION_MESSAGE,
  FlowAlert,
  FlowButton,
  FlowSheet,
  flowErrorMessage,
  MISSING_FIELDS_MESSAGE,
  NavBack,
  Photo,
  ReviewCheckRow,
  ScreenFooter,
} from "./bits";

const COMPLETE_MESSAGE = "Everything is filled in. Check the listing once more before it goes live.";

/**
 * The review page and its publish confirmation sheet. Nothing goes live until
 * the lister ticks "I reviewed these details" and confirms; a stale review is
 * staged again instead of publishing out of date details.
 */
export function ReviewView({ listingId }: { listingId?: string }) {
  const router = useRouter();
  const { data, loading, error, refresh, refreshError, apply } = useListingDraft(listingId);
  const [staged, setStaged] = useState<HomesListingReview | undefined>(undefined);
  const [sheet, setSheet] = useState<"none" | "confirm" | "success">("none");
  const [checked, setChecked] = useState(false);
  const [staging, setStaging] = useState(false);
  const [publicationWarning, setPublicationWarning] = useState<string>();
  const [publishing, setPublishing] = useState(false);
  const [privateBusy, setPrivateBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/listings" as never);
  };

  const openDraft = () => {
    if (!data) return;
    router.replace(`/homes/listings/draft?listing=${data.id}` as never);
  };

  const openPublished = () => {
    if (!data) return;
    router.replace(`/homes/listings/${data.id}` as never);
  };

  /** Stages the exact review the sheet asks the lister to confirm. */
  const beginPublish = async () => {
    if (!data || data.missingFields.length > 0) return;
    setStaging(true);
    setNotice(undefined);
    setFailure(undefined);
    try {
      const result = await stageReview(data.id, data.version);
      setStaged(result.review);
      setChecked(false);
      setStale(false);
      setSheet("confirm");
    } catch (cause) {
      setNotice(flowErrorMessage(cause, "We couldn't prepare the review. Try again in a moment."));
      await refresh();
    } finally {
      setStaging(false);
    }
  };

  const confirmPublish = async () => {
    if (!data || !staged?.rentalCosts || !checked || publishing) return;
    setPublishing(true);
    setFailure(undefined);
    try {
      const result = await publishListing(data.id, { confirmationToken: staged.confirmationToken });
      apply(result.draft);
      setPublicationWarning(result.matchingWarning);
      if (result.draft.status === "published") setSheet("success");
      else {
        setSheet("none");
        setStaged(undefined);
        setNotice("This listing is no longer published. Open its current details to continue.");
      }
    } catch (cause) {
      if (cause instanceof LocalApiError && cause.code === "stale_review") {
        setSheet("none");
        setStaged(undefined);
        setStale(true);
        await refresh();
      } else {
        setFailure(flowErrorMessage(cause, CONNECTION_MESSAGE));
      }
    } finally {
      setPublishing(false);
    }
  };

  const keepPrivate = async () => {
    if (!data) return;
    setPrivateBusy(true);
    setNotice(undefined);
    try {
      if (staged) {
        await keepListingPrivate(data.id, { confirmationToken: staged.confirmationToken });
        setStaged(undefined);
        setSheet("none");
      }
      openDraft();
    } catch (cause) {
      setNotice(flowErrorMessage(cause, "We couldn't keep the listing private. Try again in a moment."));
    } finally {
      setPrivateBusy(false);
    }
  };

  if (loading && !data) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <NavBack onPress={back} />
        <View className="px-5 pt-2">
          <Skeleton className="h-8 w-56 rounded-md" />
          <Skeleton className="mt-3 h-7 w-20 rounded-sm" />
          <View className="mt-5 rounded-lg border border-border p-4">
            <Skeleton className="h-52 w-full rounded-md" />
            <Skeleton className="mt-4 h-5 w-40 rounded-sm" />
            <Skeleton className="mt-3 h-4 w-52 rounded-sm" />
            <Skeleton className="mt-2 h-4 w-44 rounded-sm" />
          </View>
          <View className="mt-5 gap-4 rounded-lg border border-border p-4">
            <Skeleton className="h-10 w-full rounded-sm" />
            <Skeleton className="h-10 w-full rounded-sm" />
            <Skeleton className="h-10 w-full rounded-sm" />
          </View>
        </View>
      </View>
    );
  }

  if (error && !data) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <NavBack onPress={back} />
        <View className="px-5 pt-2">
          <FlowAlert tone="danger" message={CONNECTION_MESSAGE} onDismiss={() => void refresh()} />
        </View>
        <LoadError error={error} subject="this listing" onRetry={() => void refresh()} className="mt-10" />
      </View>
    );
  }

  if (!data) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <NavBack onPress={back} />
        <View className="px-5 pt-6">
          <Text variant="heading" accessibilityRole="header">
            Nothing to review
          </Text>
          <Text tone="muted" className="mt-2">
            There is no listing to review for this account.
          </Text>
          <FlowButton title="Open my listings" variant="secondary" className="mt-6" onPress={() => router.replace("/homes/listings" as never)} />
        </View>
      </View>
    );
  }

  const terminal = data.status !== "draft" && data.status !== "review";
  const hasMissing = data.missingFields.length > 0;
  const banner =
    notice ??
    (refreshError ? flowErrorMessage(refreshError, CONNECTION_MESSAGE) : undefined);

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never" contentContainerClassName="pb-6">
        <NavBack onPress={back} />

        {banner ? (
          <View className="px-5 pb-2">
            <FlowAlert
              tone="danger"
              message={banner}
              onDismiss={() => {
                if (notice) setNotice(undefined);
                else void refresh();
              }}
            />
          </View>
        ) : null}

        <View className="px-5 pt-2">
          <Text variant="heading" accessibilityRole="header">
            Review your listing
          </Text>
          <View className="mt-2">
            <Pill label={statusLabel(data.status)} tone={statusTone(data.status)} icon={statusIcon(data.status)} />
          </View>
        </View>

        <View className={stale ? "mt-5 px-5 opacity-40" : "mt-5 px-5"}>
          <View className="overflow-hidden rounded-lg border border-border bg-surface shadow-card">
            <Photo className="h-40" />
            <View className="px-5 pb-5 pt-4">
              <Text variant="cardTitle" className="tabular-nums">
                {rentAmount(data.rentMinorUnits)}
                {rentPeriodLabel(data.rentPeriod) ? (
                  <Text variant="caption" tone="muted">
                    {" "}
                    {rentPeriodLabel(data.rentPeriod)}
                  </Text>
                ) : null}
              </Text>
              <Text variant="caption" className="mt-2">
                {listingTitle(data)}
              </Text>
              <Text variant="caption" tone="muted">
                {availabilitySentence(data.availabilityDate)}
              </Text>
            </View>
          </View>
        </View>

        {data.status === "published" ? (
          <View className="mt-5 px-5">
            <FlowAlert tone={publicationWarning ? "warn" : "success"} message={publicationWarning ?? "Live for matching"} />
          </View>
        ) : terminal || stale ? null : hasMissing ? (
          <View className="mt-5 px-5">
            <FlowAlert tone="warn" message={MISSING_FIELDS_MESSAGE} />
          </View>
        ) : (
          <View className="mt-5 px-5">
            <FlowAlert tone="success" message={COMPLETE_MESSAGE} />
          </View>
        )}

        <View className={stale ? "mt-4 px-5 opacity-40" : "mt-4 px-5"}>
          <ListGroup>
            {REVIEW_ROWS.map((row, index) => (
              <ReviewCheckRow
                key={row.key}
                label={row.label}
                complete={terminal || isRowComplete(data, row)}
                onFillIn={() => router.push(`/homes/listings/setup-${stepNumber(row.step)}?listing=${data.id}` as never)}
                className={index > 0 ? "border-t border-border" : undefined}
              />
            ))}
          </ListGroup>
        </View>
      </ScrollView>

      <ScreenFooter showNote={!terminal}>
        {terminal ? (
          <FlowButton title="View listing" onPress={openPublished} />
        ) : (
          <>
            {stale ? (
              <FlowButton title="Review again" loading={staging} onPress={() => void beginPublish()} />
            ) : (
              <FlowButton
                title="Publish listing"
                loading={staging || publishing}
                disabled={hasMissing}
                onPress={() => void beginPublish()}
              />
            )}
            <FlowButton title="Keep private" variant="secondary" loading={privateBusy} disabled={staging || publishing} onPress={() => void keepPrivate()} />
          </>
        )}
      </ScreenFooter>

      <FlowSheet
        visible={sheet === "confirm"}
        title="Publish this listing?"
        onClose={() => {
          if (!publishing) setSheet("none");
        }}
      >
        {failure ? (
          <View className="mt-4">
            <FlowAlert tone="danger" message={failure} onDismiss={() => setFailure(undefined)} />
          </View>
        ) : null}
        <View className="mt-4">
          {staged?.rentalCosts ? <RentalCostBreakdownView costs={staged.rentalCosts} review /> : <FlowAlert tone="danger" message="The itemised costs could not be loaded. Review the listing again before publishing." />}
          <Text className="mt-4">{staged?.summary}</Text>
        </View>
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked }}
          onPress={() => setChecked((value) => !value)}
          disabled={publishing || !staged?.rentalCosts}
          className="mt-3 min-h-12 flex-row items-center gap-3 active:opacity-70"
        >
          <View className={checked ? "size-6 items-center justify-center rounded-sm bg-ink" : "size-6 items-center justify-center rounded-sm border border-ink-muted bg-surface"}>
            {checked ? <Icon name="check" size={16} tone="inverse" /> : null}
          </View>
          <Text variant="body" className="font-jakarta-medium">
            I reviewed these details
          </Text>
        </Pressable>
        <View className="mb-2 mt-3 gap-3">
          <FlowButton title="Publish listing" loading={publishing} disabled={!checked || !staged?.rentalCosts} onPress={() => void confirmPublish()} />
          <FlowButton title="Keep private" variant="secondary" disabled={publishing} onPress={() => void keepPrivate()} />
        </View>
      </FlowSheet>

      <FlowSheet visible={sheet === "success"} onClose={openPublished}>
        <View className="items-center pb-1 pt-2">
          <View className="size-14 items-center justify-center rounded-lg bg-success-soft">
            <Icon name="success" size={28} tone="success" />
          </View>
          <View className="mt-4">
            <Pill label="Published" tone="success" icon="checkCircle" />
          </View>
          <Text variant="title" accessibilityRole="header" className="mt-3">
            {publicationWarning ? "Published" : "Live for matching"}
          </Text>
        </View>
        {publicationWarning ? <FlowAlert tone="warn" message={publicationWarning} /> : null}
        {failure ? <FlowAlert tone="danger" message={failure} onDismiss={() => setFailure(undefined)} /> : null}
        <View className="mb-2 mt-6 gap-3">
          {publicationWarning ? <FlowButton title="Retry matching" variant="secondary" loading={publishing} onPress={() => void confirmPublish()} /> : null}
          <FlowButton title="View listing" onPress={openPublished} />
        </View>
      </FlowSheet>
    </View>
  );
}
