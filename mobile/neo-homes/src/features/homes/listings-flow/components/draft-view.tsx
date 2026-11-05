import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { ListGroup, ListRow, Pill } from "@/components/homes/handoff";
import { LoadError } from "@/components/load-error";
import { Icon, Skeleton, Text } from "@/components/ui";
import { withdrawListing } from "@/features/homes/listings/api";
import type { HomesListingDraft } from "@/features/homes/listings/types";
import { useListingDraft } from "@/features/homes/listings/use-homes-listings";

import {
  availabilitySentence,
  feesSummary,
  listingTitle,
  mediaCountLabel,
  rentAmount,
  rentPeriodLabel,
  statusIcon,
  statusLabel,
  statusTone,
  stepNumber,
} from "../format";
import {
  CONNECTION_MESSAGE,
  FlowAlert,
  FlowButton,
  FlowSheet,
  flowErrorMessage,
  NavBack,
  Photo,
  ScreenFooter,
} from "./bits";

/**
 * The draft summary. It is the screen the handoff labels "Draft": one marked
 * photo slot, the three facts the lister checks, and the two actions that own
 * the draft. A missing detail is called out before the facts.
 */
export function DraftView({ listingId, ensureDraft = false }: { listingId?: string; ensureDraft?: boolean }) {
  const router = useRouter();
  const { data: draft, loading, error, refresh, refreshError, apply } = useListingDraft(listingId, { ensureDraft });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/listings" as never);
  };

  const openSetup = () => {
    if (!draft) return;
    router.push(`/homes/listings/setup-${stepNumber(draft.nextStep.id)}?listing=${draft.id}` as never);
  };

  const openStep = (step: number) => {
    if (!draft) return;
    router.push(`/homes/listings/setup-${step}?listing=${draft.id}` as never);
  };

  const removeDraft = async () => {
    if (!draft) return;
    setSaving(true);
    setNotice(undefined);
    try {
      const updated = await withdrawListing(draft.id);
      apply(updated);
      setDeleteOpen(false);
      router.replace("/homes/listings" as never);
    } catch (cause) {
      setNotice(flowErrorMessage(cause, "We couldn't remove this draft. Try again in a moment."));
      setDeleteOpen(false);
    } finally {
      setSaving(false);
    }
  };

  if (loading && !draft) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <NavBack onPress={back} />
        <View className="px-5 pt-4">
          <View className="flex-row items-center justify-between">
            <Skeleton className="h-8 w-28 rounded-md" />
            <Skeleton className="h-7 w-20 rounded-sm" />
          </View>
          <View className="mt-5 rounded-lg border border-border bg-surface p-4">
            <Skeleton className="h-44 w-full rounded-md" />
            <Skeleton className="mt-4 h-5 w-56 rounded-sm" />
            <Skeleton className="mt-3 h-6 w-40 rounded-sm" />
            <Skeleton className="mt-3 h-4 w-48 rounded-sm" />
          </View>
          <View className="mt-5 gap-4 rounded-lg border border-border p-4">
            <Skeleton className="h-10 w-full rounded-sm" />
            <Skeleton className="h-10 w-full rounded-sm" />
            <Skeleton className="h-10 w-full rounded-sm" />
          </View>
        </View>
        <ScreenFooter>
          <FlowButton title="Edit the listing" disabled />
          <FlowButton title="Delete draft" variant="text" tone="danger" icon="close" disabled />
        </ScreenFooter>
      </View>
    );
  }

  if (error && !draft) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <NavBack onPress={back} />
        <View className="px-5 pt-4">
          <FlowAlert tone="danger" message={CONNECTION_MESSAGE} onDismiss={() => void refresh()} />
        </View>
        <LoadError error={error} subject="this listing" onRetry={() => void refresh()} className="mt-10" />
      </View>
    );
  }

  if (!draft) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <NavBack onPress={back} />
        <View className="px-5 pt-6">
          <Text variant="heading" accessibilityRole="header">
            No draft yet
          </Text>
          <Text tone="muted" className="mt-2">
            Start a listing and its saved answers will appear here.
          </Text>
          <FlowButton title="Open my listings" variant="secondary" className="mt-6" onPress={() => router.replace("/homes/listings" as never)} />
        </View>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never" contentContainerClassName="pb-6">
        <NavBack onPress={back} />

        {refreshError || notice ? (
          <View className="px-5 pb-2">
            <FlowAlert
              tone="danger"
              message={notice ?? flowErrorMessage(refreshError, CONNECTION_MESSAGE)}
              onDismiss={() => {
                if (notice) setNotice(undefined);
                else void refresh();
              }}
            />
          </View>
        ) : null}

        {!readyToPublish(draft) ? (
          <View className="px-5 pb-2">
            <FlowAlert tone="warn" message="Some details are still missing. Fill them in before you publish." />
          </View>
        ) : null}

        <View className="flex-row items-center justify-between px-5 pt-4">
          <Text variant="heading" accessibilityRole="header">
            Draft
          </Text>
          <Pill label={statusLabel(draft.status)} tone={statusTone(draft.status)} icon={statusIcon(draft.status)} />
        </View>

        <View className="mt-5 px-5">
          <View className="overflow-hidden rounded-lg border border-border bg-surface shadow-card">
            {draft.media.length > 0 ? (
              <Photo className={readyToPublish(draft) ? "h-61" : "h-50"} />
            ) : (
              <View className={readyToPublish(draft) ? "h-61 items-center justify-center gap-2 bg-surface-muted" : "h-50 items-center justify-center gap-2 bg-surface-muted"}>
                <Icon name="listings" size={24} tone="subtle" />
                <Text variant="caption" tone="muted">Photos not approved yet.</Text>
              </View>
            )}
            <View className="px-5 pb-5 pt-4">
              <Text variant="cardTitle">{listingTitle(draft)}</Text>
              <View className="mt-3 flex-row items-baseline gap-1.5">
                <Text variant="title" className="tabular-nums">
                  {rentAmount(draft.rentMinorUnits)}
                </Text>
                {rentPeriodLabel(draft.rentPeriod) ? (
                  <Text variant="caption" tone="muted">
                    {rentPeriodLabel(draft.rentPeriod)}
                  </Text>
                ) : null}
              </View>
              <Text variant="caption" tone="muted" className="mt-1">
                {availabilitySentence(draft.availabilityDate)}
              </Text>
            </View>
          </View>
        </View>

        <View className="mt-5 px-5">
          <ListGroup>
            <ListRow
              first
              icon="policy"
              title="Fees"
              subtitle={feesSummary(draft)}
              trailing={draft.missingFields.some((field) => field.includes("fee")) ? <Icon name="warning" size={18} tone="danger" /> : undefined}
              onPress={() => openStep(4)}
            />
            <ListRow
              icon="listings"
              title="Media"
              subtitle={mediaCountLabel(draft.media)}
              trailing={draft.missingFields.some((field) => field.includes("media") || field.includes("photo")) ? <Icon name="warning" size={18} tone="danger" /> : undefined}
              onPress={() => openStep(8)}
            />
            <ListRow
              icon="lock"
              title="Private location"
              subtitle={draft.hasExactLocation ? "Private" : "Not pinned"}
              trailing={draft.missingFields.some((field) => field.includes("location")) ? <Icon name="warning" size={18} tone="danger" /> : undefined}
              onPress={() => {
                router.push(`/homes/listings/location?listing=${draft.id}` as never);
              }}
            />
          </ListGroup>
        </View>
      </ScrollView>

      <ScreenFooter showNote={false}>
        <FlowButton title="Edit the listing" loading={saving && !deleteOpen} onPress={openSetup} />
        <FlowButton title="Delete draft" variant="text" tone="danger" flowIcon="trash" disabled={saving} onPress={() => setDeleteOpen(true)} />
      </ScreenFooter>

      <FlowSheet visible={deleteOpen} title="Delete draft" onClose={() => setDeleteOpen(false)}>
        <View className="mt-5 gap-3">
          <FlowButton title="Delete draft" variant="dangerfill" flowIcon="trash" loading={saving} onPress={() => void removeDraft()} />
          <FlowButton title="Not now" variant="secondary" disabled={saving} onPress={() => setDeleteOpen(false)} />
        </View>
      </FlowSheet>
    </View>
  );
}

function readyToPublish(draft: HomesListingDraft): boolean {
  return draft.missingFields.length === 0;
}

