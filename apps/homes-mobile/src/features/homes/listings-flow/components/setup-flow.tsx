import { StatusBar } from "expo-status-bar";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { HomesMapView } from "@/features/homes/maps-details";
import { Icon, SegmentedControl, Skeleton, Text } from "@/components/ui";
import { LoadError } from "@/components/load-error";
import {
  confirmNoFees,
  removeFee,
  removeMedia,
  saveDetails,
  saveFee,
  saveRole,
  uploadMedia,
} from "@/features/homes/listings/api";
import { formatMinorUnitsForInput, formatNaira, isValidAvailabilityDate, parseRentToMinorUnits } from "@/features/homes/listings/format";
import { mediaClientId, pickListingMedia } from "@/features/homes/listings/media-picker";
import type { HomesListingDraft } from "@/features/homes/listings/types";
import { useListingDraft } from "@/features/homes/listings/use-homes-listings";

import {
  APARTMENT_TYPE_SUGGESTIONS,
  AREA_SUGGESTIONS,
  isRowComplete,
  REVIEW_ROWS,
  SETUP_STEP_IDS,
  stepIndexToId,
  stepNumber,
  stepTitle,
  visibleMedia,
} from "../format";
import { openListingMediaSettings, requestListingMediaAccess } from "../media-access";
import {
  AddMediaTile,
  ChoiceCard,
  CONNECTION_MESSAGE,
  Field,
  FieldSuggestions,
  FlowAlert,
  FlowButton,
  FlowIcon,
  FlowSheet,
  flowErrorMessage,
  MediaGroup,
  MediaTile,
  mediaClassificationTitle,
  MEDIA_CLASSIFICATIONS,
  MISSING_FIELDS_MESSAGE,
  NavBack,
  ScreenFooter,
  StepHeader,
  SwitchRow,
  TextLink,
  type MediaClassification,
  type MediaTileState,
} from "./bits";

// The permission prompt should only introduce the source choices once per app
// session; the sheet itself stays local to the current step mount.
let mediaPermissionAsked = false;

/** The guided listing setup, one route per step, exactly as the handoff draws it. */
export function SetupFlow({ step }: { step: number }) {
  const params = useLocalSearchParams<{ listing?: string }>();
  const listingId = typeof params.listing === "string" ? params.listing : undefined;
  const router = useRouter();
  const { data: draft, loading, error, refresh, refreshError, apply } = useListingDraft(listingId, { ensureDraft: true });

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/listings" as never);
  };

  if (loading) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <NavBack onPress={back} />
        <View className="px-5 pt-2">
          <Skeleton className="h-4 w-24 rounded-sm" />
          <Skeleton className="mt-3 h-1 w-full rounded-full" />
          <Skeleton className="mt-6 h-8 w-56 rounded-md" />
          <Skeleton className="mt-8 h-14 w-full rounded-md" />
          <Skeleton className="mt-3 h-14 w-full rounded-md" />
          <Skeleton className="mt-3 h-14 w-full rounded-md" />
        </View>
      </View>
    );
  }

  if (error && !draft) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <NavBack onPress={back} />
        <LoadError error={error} subject="this listing" onRetry={() => void refresh()} className="mt-10" />
      </View>
    );
  }

  if (!draft) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <NavBack onPress={back} />
        <View className="px-5 pt-8">
          <Text variant="heading" accessibilityRole="header">
            Listing unavailable
          </Text>
          <Text tone="muted" className="mt-2">
            This draft is not available in your account.
          </Text>
          <FlowButton title="Open my listings" variant="secondary" className="mt-6" onPress={() => router.replace("/homes/listings" as never)} />
        </View>
      </View>
    );
  }

  // The form remounts when the canonical version changes, so every field seeds
  // itself from the saved draft without an effect that writes state.
  return (
    <SetupScreen
      key={`${draft.id}:${draft.version}:${step}`}
      step={step}
      draft={draft}
      refreshError={refreshError}
      onRefresh={refresh}
      apply={apply}
      onBack={back}
    />
  );
}

function SetupScreen({
  step,
  draft,
  refreshError,
  onRefresh,
  apply,
  onBack,
}: {
  step: number;
  draft: HomesListingDraft;
  refreshError: Error | undefined;
  onRefresh: () => Promise<void>;
  apply: (draft: HomesListingDraft) => void;
  onBack: () => void;
}) {
  const router = useRouter();
  const stepId = stepIndexToId(step);

  const [role, setRole] = useState<"moving_out" | "agent">(draft.listerRole ?? "moving_out");
  const [agencyName, setAgencyName] = useState(draft.agencyName ?? "");
  const [apartmentType, setApartmentType] = useState(draft.apartmentType ?? "");
  const [rent, setRent] = useState(formatMinorUnitsForInput(draft.rentMinorUnits));
  const [period, setPeriod] = useState<"monthly" | "annual">(draft.rentPeriod ?? "monthly");
  const [upfront, setUpfront] = useState(draft.rentPeriodsDueUpfront === undefined ? "" : String(draft.rentPeriodsDueUpfront));
  const [noOtherFees, setNoOtherFees] = useState(draft.fees.length === 0 && draft.feesConfirmed);
  const [feeLabel, setFeeLabel] = useState("");
  const [feeAmount, setFeeAmount] = useState("");
  const [feeCadence, setFeeCadence] = useState<"one_time" | "monthly" | "annual">("monthly");
  const [feeDue, setFeeDue] = useState<"upfront" | "later">("upfront");
  const [date, setDate] = useState(draft.availabilityDate ?? "");
  const [availableNow, setAvailableNow] = useState(false);
  const [areaLabel, setAreaLabel] = useState(draft.areaLabel ?? "");
  const [search, setSearch] = useState("");

  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [validation, setValidation] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);

  const [uploading, setUploading] = useState(false);
  const [pendingClassification, setPendingClassification] = useState<MediaClassification>("interior");
  const [failedClassification, setFailedClassification] = useState<MediaClassification | undefined>(undefined);
  const [permissionAsked, setPermissionAsked] = useState(mediaPermissionAsked);
  const [mediaSheet, setMediaSheet] = useState<"none" | "rationale" | "sources" | "denied">("none");

  const run = async (action: () => Promise<HomesListingDraft | undefined>): Promise<boolean> => {
    setSaving(true);
    setValidation(false);
    setFailure(undefined);
    try {
      const updated = await action();
      if (updated) apply(updated);
      return true;
    } catch (cause) {
      setFailure(flowErrorMessage(cause, "That change was not saved. Try again in a moment."));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const goBack = onBack;

  const goToStep = (next: number) => {
    if (next > SETUP_STEP_IDS.length) {
      router.push(`/homes/listings/review?listing=${draft.id}` as never);
      return;
    }
    router.push(`/homes/listings/setup-${next}?listing=${draft.id}` as never);
  };

  const finishLater = () => {
    router.replace("/homes/listings" as never);
  };

  const openLocation = () => {
    router.push(`/homes/listings/location?listing=${draft.id}` as never);
  };

  const invalidate = () => setValidation(true);

  /** Saves the current step and moves on (or stays when a field is missing). */
  const submit = async (target: "next" | "index") => {
    if (stepId === "role") {
      if (role === "agent" && !agencyName.trim()) {
        invalidate();
        return;
      }
      const ok = await run(async () =>
        saveRole(draft.id, {
          listerRole: role,
          ...(role === "agent" && agencyName.trim() ? { agencyName: agencyName.trim() } : {}),
        }),
      );
      if (ok) {
        if (target === "next") goToStep(step + 1);
        else finishLater();
      }
      return;
    }

    if (stepId === "apartment") {
      if (!apartmentType.trim()) {
        invalidate();
        return;
      }
      const ok = await run(async () => (await saveDetails(draft.id, { expectedVersion: draft.version, apartmentType: apartmentType.trim() })).draft);
      if (ok) {
        if (target === "next") goToStep(step + 1);
        else finishLater();
      }
      return;
    }

    if (stepId === "rent") {
      const minorUnits = parseRentToMinorUnits(rent);
      if (minorUnits === undefined) {
        invalidate();
        return;
      }
      const periods = upfront.trim() === "" ? undefined : Number(upfront.trim());
      if (periods !== undefined && (!Number.isInteger(periods) || periods < 1)) {
        invalidate();
        return;
      }
      const ok = await run(
        async () =>
          (
            await saveDetails(draft.id, {
              expectedVersion: draft.version,
              rentMinorUnits: minorUnits,
              rentPeriod: period,
              ...(periods !== undefined ? { rentPeriodsDueUpfront: periods } : {}),
            })
          ).draft,
      );
      if (ok) {
        if (target === "next") goToStep(step + 1);
        else finishLater();
      }
      return;
    }

    if (stepId === "fees") {
      if (noOtherFees && draft.fees.length > 0) {
        invalidate();
        return;
      }
      if (noOtherFees) {
        const ok = await run(async () => confirmNoFees(draft.id, draft.version));
        if (ok) {
          if (target === "next") goToStep(step + 1);
          else finishLater();
        }
        return;
      }
      const minorUnits = parseRentToMinorUnits(feeAmount);
      const hasDraftFee = feeLabel.trim().length > 0 || feeAmount.trim().length > 0;
      if (hasDraftFee && (!feeLabel.trim() || minorUnits === undefined)) {
        invalidate();
        return;
      }
      if (!hasDraftFee && draft.fees.length === 0) {
        invalidate();
        return;
      }
      const ok = await run(async () => {
        let current = draft;
        if (hasDraftFee && minorUnits !== undefined) {
          const added = await saveFee(draft.id, {
            expectedVersion: current.version,
            label: feeLabel.trim(),
            amountMinorUnits: minorUnits,
            cadence: feeCadence,
            dueTiming: feeDue,
          });
          current = added.draft;
        }
        const confirmed = await saveDetails(draft.id, { expectedVersion: current.version, feesConfirmed: true });
        return confirmed.draft;
      });
      if (ok) {
        if (target === "next") goToStep(step + 1);
        else finishLater();
      }
      return;
    }

    if (stepId === "availability") {
      const value = availableNow ? new Date().toISOString().slice(0, 10) : date.trim();
      if (!isValidAvailabilityDate(value)) {
        invalidate();
        return;
      }
      const ok = await run(async () => (await saveDetails(draft.id, { expectedVersion: draft.version, availabilityDate: value })).draft);
      if (ok) {
        if (target === "next") goToStep(step + 1);
        else finishLater();
      }
      return;
    }

    if (stepId === "area") {
      if (!areaLabel.trim()) {
        invalidate();
        return;
      }
      const ok = await run(async () => (await saveDetails(draft.id, { expectedVersion: draft.version, areaLabel: areaLabel.trim() })).draft);
      if (ok) {
        if (target === "next") goToStep(step + 1);
        else finishLater();
      }
      return;
    }

    if (stepId === "location") {
      if (!draft.hasExactLocation) {
        invalidate();
        return;
      }
      if (target === "next") goToStep(step + 1);
      else finishLater();
      return;
    }

    if (stepId === "media") {
      const mediaMissing = draft.missingFields.some(
        (field) => field === "interior photo or walkthrough" || field === "exterior or surroundings media",
      );
      if (mediaMissing) {
        invalidate();
        return;
      }
      if (target === "next") goToStep(step + 1);
      else finishLater();
      return;
    }

    // Review step: the review route owns the publish confirmation.
    if (target === "index") {
      finishLater();
      return;
    }
    router.push(`/homes/listings/review?listing=${draft.id}` as never);
  };

  const pickAndUpload = async (classification: MediaClassification, source: "library" | "camera" = "library") => {
    setUploading(true);
    setFailedClassification(undefined);
    setNotice(undefined);
    try {
      const picked = await pickListingMedia(source);
      if (!picked.ok) {
        if (/settings/i.test(picked.reason)) setMediaSheet("denied");
        else if (!/no photo or video was chosen/i.test(picked.reason)) {
          setFailedClassification(classification);
          setNotice(picked.reason);
        }
        return;
      }
      const result = await uploadMedia(draft.id, {
        expectedVersion: draft.version,
        classification,
        clientMediaId: mediaClientId(picked.media.fileName, picked.media.byteSize),
        fileName: picked.media.fileName,
        contentType: picked.media.contentType,
        dataBase64: picked.media.dataBase64,
      });
      apply(result.draft);
    } catch (cause) {
      setFailedClassification(classification);
      setNotice(flowErrorMessage(cause, "That media could not be uploaded. Try again."));
    } finally {
      setUploading(false);
    }
  };

  const startAdding = (classification: MediaClassification) => {
    setPendingClassification(classification);
    setMediaSheet(permissionAsked ? "sources" : "rationale");
  };

  const allowAccess = async () => {
    const permission = await requestListingMediaAccess();
    mediaPermissionAsked = true;
    setPermissionAsked(true);
    setMediaSheet(permission.granted ? "sources" : "denied");
  };

  const heading = stepTitle(stepId);
  const banner = failure ?? (refreshError ? flowErrorMessage(refreshError, CONNECTION_MESSAGE) : undefined);

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never" keyboardShouldPersistTaps="handled" contentContainerClassName="pb-6">
        <NavBack onPress={goBack} />

        {banner ? (
          <View className="px-5 pb-2">
            <FlowAlert
              tone="danger"
              message={banner}
              onDismiss={failure ? () => setFailure(undefined) : () => void onRefresh()}
            />
          </View>
        ) : null}
        {notice && !banner ? (
          <View className="px-5 pb-2">
            <FlowAlert tone="neutral" message={notice} onDismiss={() => setNotice(undefined)} />
          </View>
        ) : null}
        {validation ? (
          <View className="px-5 pb-2">
            <FlowAlert tone="warn" message={MISSING_FIELDS_MESSAGE} onDismiss={() => setValidation(false)} />
          </View>
        ) : null}

        <StepHeader
          step={stepNumber(stepId)}
          heading={heading}
          description={stepId === "location" ? "The pin is private. Renters see the public area only." : undefined}
        />

        <View className="mt-6 px-5">
          {stepId === "role" ? (
            <View className="gap-3">
              <View accessibilityRole="radiogroup" className="gap-3">
                <ChoiceCard icon="home" title="I'm moving out" selected={role === "moving_out"} onPress={() => { setRole("moving_out"); setValidation(false); }} />
                <ChoiceCard icon="listings" title="I'm an agent" selected={role === "agent"} onPress={() => { setRole("agent"); setValidation(false); }} />
              </View>
              {role === "agent" ? (
                <Field
                  label="Agency"
                  value={agencyName}
                  onChangeText={(value) => { setAgencyName(value); setValidation(false); }}
                  placeholder="Agency name"
                  autoCapitalize="words"
                  returnKeyType="done"
                  disabled={saving}
                  className="mt-3"
                />
              ) : null}
            </View>
          ) : null}

          {stepId === "apartment" ? (
            <View>
              <Field
                label="Apartment type"
                value={apartmentType}
                onChangeText={(value) => { setApartmentType(value); setValidation(false); }}
                placeholder="2 bedroom flat"
                autoCapitalize="words"
                returnKeyType="done"
                disabled={saving}
              />
              <View className="mt-4">
                <FieldSuggestions items={APARTMENT_TYPE_SUGGESTIONS} onSelect={(value) => { setApartmentType(value); setValidation(false); }} />
              </View>
            </View>
          ) : null}

          {stepId === "rent" ? (
            <View>
              <Field
                label="Rent"
                prefix="₦"
                value={rent}
                onChangeText={(value) => { setRent(value); setValidation(false); }}
                placeholder="3500000"
                keyboardType="number-pad"
                helper="Other fees are added separately."
                disabled={saving}
              />
              <View className="mt-5">
                <SegmentedControl
                  options={[
                    { value: "monthly", label: "Monthly" },
                    { value: "annual", label: "Annual" },
                  ]}
                  value={period}
                  onChange={(value) => { setPeriod(value); setValidation(false); }}
                />
              </View>
              <Field
                label="Periods due upfront"
                value={upfront}
                onChangeText={(value) => { setUpfront(value); setValidation(false); }}
                placeholder="1"
                keyboardType="number-pad"
                disabled={saving}
                className="mt-5"
                helper={
                  draft.rentPeriodsDueUpfront === undefined
                    ? "The service asks how many rent periods are paid before moving in."
                    : undefined
                }
              />
            </View>
          ) : null}

          {stepId === "fees" ? (
            <View>
              <SwitchRow
                label="No other fees"
                value={noOtherFees}
                onValueChange={(value) => { setNoOtherFees(value); setValidation(false); }}
                disabled={saving}
              />
              {!noOtherFees ? (
                <View className="mt-4 rounded-lg border border-border bg-surface p-5">
                  {draft.fees.length > 0 ? (
                    <View className="mb-4">
                      {draft.fees.map((fee) => (
                        <View key={fee.id} className="flex-row items-center gap-3 border-b border-border py-3 last:border-b-0">
                          <View className="min-w-0 flex-1">
                            <Text variant="label">{fee.label}</Text>
                            <Text variant="footnote" tone="muted">
                              {feeCadenceLabel(fee.cadence)} · {formatNaira(fee.amountMinorUnits)}
                            </Text>
                          </View>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Remove ${fee.label}`}
                            hitSlop={6}
                            onPress={() =>
                              void run(async () => {
                                const updated = await removeFee(draft.id, fee.id);
                                return updated;
                              })
                            }
                            className="size-11 items-center justify-center active:opacity-70"
                          >
                            <Icon name="close" size={18} tone="muted" />
                          </Pressable>
                        </View>
                      ))}
                    </View>
                  ) : null}
                  <View className="gap-4">
                    <Field
                      label="Label"
                      value={feeLabel}
                      onChangeText={(value) => { setFeeLabel(value); setValidation(false); }}
                      placeholder="Service charge"
                      disabled={saving}
                    />
                    <Field
                      label="Amount"
                      prefix="₦"
                      value={feeAmount}
                      onChangeText={(value) => { setFeeAmount(value); setValidation(false); }}
                      placeholder="50000"
                      keyboardType="number-pad"
                      disabled={saving}
                    />
                    <View>
                      <Text variant="label" className="mb-2 font-jakarta-medium">
                        Cadence
                      </Text>
                      <SegmentedControl
                        options={[
                          { value: "one_time", label: "One-off" },
                          { value: "monthly", label: "Monthly" },
                          { value: "annual", label: "Annual" },
                        ]}
                        value={feeCadence}
                        onChange={setFeeCadence}
                      />
                    </View>
                    <View>
                      <Text variant="label" className="mb-2 font-jakarta-medium">
                        Due
                      </Text>
                      <SegmentedControl
                        options={[
                          { value: "upfront", label: "Due upfront" },
                          { value: "later", label: "On move-in" },
                        ]}
                        value={feeDue}
                        onChange={setFeeDue}
                      />
                    </View>
                  </View>
                  <View className="mt-3">
                    <FlowButton
                      title="Add another fee"
                      variant="secondary"
                      size="sm"
                      disabled={saving}
                      onPress={() =>
                        void run(async () => {
                          const minorUnits = parseRentToMinorUnits(feeAmount);
                          if (!feeLabel.trim() || minorUnits === undefined) {
                            invalidate();
                            return undefined;
                          }
                          const added = await saveFee(draft.id, {
                            expectedVersion: draft.version,
                            label: feeLabel.trim(),
                            amountMinorUnits: minorUnits,
                            cadence: feeCadence,
                            dueTiming: feeDue,
                          });
                          setFeeLabel("");
                          setFeeAmount("");
                          return added.draft;
                        })
                      }
                    />
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}

          {stepId === "availability" ? (
            <View>
              <Field
                label="Date"
                icon="calendar"
                value={availableNow ? new Date().toISOString().slice(0, 10) : date}
                onChangeText={(value) => { setDate(value); setValidation(false); }}
                placeholder="2026-10-28"
                autoCapitalize="none"
                keyboardType="numbers-and-punctuation"
                disabled={saving || availableNow}
                helper={availableNow ? undefined : "Year-month-day, for example 2026-10-28."}
              />
              <View className="mt-4">
                <SwitchRow
                  label="Available now"
                  value={availableNow}
                  onValueChange={(value) => {
                    setAvailableNow(value);
                    setValidation(false);
                    if (value) setDate(new Date().toISOString().slice(0, 10));
                  }}
                  disabled={saving}
                />
              </View>
            </View>
          ) : null}

          {stepId === "area" ? (
            <View>
              <Field
                label="Public area"
                value={areaLabel}
                onChangeText={(value) => { setAreaLabel(value); setValidation(false); }}
                placeholder="Gwarinpa, Abuja"
                autoCapitalize="words"
                helper="Renters see this. Never an exact address."
                disabled={saving}
              />
              <View className="mt-4">
                <FieldSuggestions items={AREA_SUGGESTIONS} onSelect={(value) => { setAreaLabel(value); setValidation(false); }} />
              </View>
            </View>
          ) : null}

          {stepId === "location" ? <LocationStep draft={draft} search={search} onSearch={setSearch} onOpen={openLocation} /> : null}

          {stepId === "media" ? (
            <MediaStep
              draft={draft}
              uploading={uploading}
              pendingClassification={pendingClassification}
              failedClassification={failedClassification}
              onStartAdding={startAdding}
              onRemove={(mediaId) =>
                void run(async () => {
                  const updated = await removeMedia(draft.id, mediaId);
                  return updated;
                })
              }
              onRetry={(classification) => void pickAndUpload(classification)}
              onDismissFailed={() => setFailedClassification(undefined)}
              onCancel={() => setUploading(false)}
            />
          ) : null}

          {stepId === "review" ? (
            <View className="rounded-lg border border-border bg-surface px-5">
              {REVIEW_ROWS.map((row, index) => {
                const complete = isRowComplete(draft, row);
                return (
                  <View key={row.key} className={index > 0 ? "border-t border-border py-3" : "py-3"}>
                    <View className="flex-row items-center justify-between gap-4">
                      <Text variant="caption" tone="muted">
                        {row.label}
                      </Text>
                      <TextLink label="Edit" onPress={() => goToStep(stepNumber(row.step))} />
                    </View>
                    {complete ? (
                      <Text variant="body" className="mt-1 font-jakarta-medium tabular-nums">
                        {row.value(draft)}
                      </Text>
                    ) : (
                      <View className="mt-1 flex-row items-center gap-1.5">
                        <Icon name="warning" size={16} tone="danger" />
                        <Text variant="body" className="font-jakarta-medium">
                          —
                        </Text>
                      </View>
                    )}
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      </ScrollView>

      <ScreenFooter>
        <FlowButton
          title={stepId === "review" ? "Review and publish" : "Save and continue"}
          trailingIcon={stepId === "review" ? undefined : "arrowRight"}
          loading={saving}
          onPress={() => void submit("next")}
        />
        <FlowButton
          title="Save and finish later"
          variant="secondary"
          disabled={saving || uploading}
          onPress={() => void submit("index")}
        />
      </ScreenFooter>

      <MediaPermissionSheet
        state={mediaSheet}
        onClose={() => setMediaSheet("none")}
        onAllowAccess={() => void allowAccess()}
        onOpenSettings={() => {
          void openListingMediaSettings();
          setMediaSheet("none");
        }}
        onPick={(source) => {
          const classification = pendingClassification;
          setMediaSheet("none");
          void pickAndUpload(classification, source);
        }}
        onFilesUnavailable={() => {
          setMediaSheet("none");
          setNotice("Choosing a file isn't available yet. Use Photo library.");
        }}
      />
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Step 7: the private map                                                     */
/* -------------------------------------------------------------------------- */

function LocationStep({
  draft,
  search,
  onSearch,
  onOpen,
}: {
  draft: HomesListingDraft;
  search: string;
  onSearch: (value: string) => void;
  onOpen: () => void;
}) {
  const center = {
    latitude: draft.latitude ?? 9.0765,
    longitude: draft.longitude ?? 7.3986,
  };
  return (
    <View>
      <Field
        icon="search"
        value={search}
        onChangeText={onSearch}
        placeholder="Search"
        returnKeyType="search"
        onSubmitEditing={onOpen}
      />
      <View className="relative mt-3 overflow-hidden rounded-lg">
        <HomesMapView
          center={center}
          marker={draft.hasExactLocation ? center : null}
          attribution="© OpenStreetMap contributors"
          accessibilityLabel="Map showing the area only"
          style={{ height: 240, borderRadius: 16 }}
          className="w-full"
        />
        <View className="absolute right-3 top-3">
          <FlowButton title="Current location" variant="secondary" size="sm" flowIcon="currentLocation" onPress={onOpen} />
        </View>
      </View>
      <View className="mt-3 flex-row items-center gap-1.5">
        <Icon name="lock" size={16} tone="muted" />
        <Text variant="caption" tone="muted">
          Only used to arrange an inspection.
        </Text>
      </View>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Step 8: the media grid                                                      */
/* -------------------------------------------------------------------------- */

function MediaStep({
  draft,
  uploading,
  pendingClassification,
  failedClassification,
  onStartAdding,
  onRemove,
  onRetry,
  onDismissFailed,
  onCancel,
}: {
  draft: HomesListingDraft;
  uploading: boolean;
  pendingClassification: MediaClassification;
  failedClassification: MediaClassification | undefined;
  onStartAdding: (classification: MediaClassification) => void;
  onRemove: (mediaId: string) => void;
  onRetry: (classification: MediaClassification) => void;
  onDismissFailed: () => void;
  onCancel: () => void;
}) {
  return (
    <View>
      {MEDIA_CLASSIFICATIONS.map((classification, index) => {
        const live = visibleMedia(draft.media).filter((item) => item.classification === classification);
        const showUploading = uploading && pendingClassification === classification;
        const showFailed = failedClassification === classification;
        return (
          <MediaGroup key={classification} title={mediaClassificationTitle(classification)} className={index === 0 ? "mt-0" : undefined}>
            {live.map((item) => {
              const tile: MediaTileState = {
                id: item.id,
                classification,
                mediaType: item.mediaType,
                failed: item.status === "rejected",
              };
              return (
                <View key={item.id} style={{ width: "31.6%" }}>
                  <MediaTile
                    tile={tile}
                    onRetry={tile.failed ? () => onRetry(classification) : undefined}
                    onRemove={() => onRemove(item.id)}
                  />
                </View>
              );
            })}
            {showFailed ? (
              <View style={{ width: "31.6%" }}>
                <MediaTile
                  tile={{ id: "failed", classification, mediaType: "photo", failed: true }}
                  onRetry={() => onRetry(classification)}
                  onRemove={onDismissFailed}
                />
              </View>
            ) : null}
            {showUploading ? (
              <View style={{ width: "31.6%" }}>
                <MediaTile tile={{ id: "uploading", classification, mediaType: "photo", uploading: true }} onCancel={onCancel} />
              </View>
            ) : null}
            <View style={{ width: "31.6%" }}>
              <AddMediaTile onPress={() => onStartAdding(classification)} disabled={uploading} />
            </View>
          </MediaGroup>
        );
      })}
      <View className="mt-6 flex-row items-start gap-2 rounded-lg bg-lavender-soft p-4">
        <Icon name="lock" size={20} tone="accent" />
        <Text variant="caption" tone="muted" className="flex-1">
          Neo only uses media you choose. Draft media stays private.
        </Text>
      </View>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* The media permission / source sheet                                         */
/* -------------------------------------------------------------------------- */

function MediaPermissionSheet({
  state,
  onClose,
  onAllowAccess,
  onOpenSettings,
  onPick,
  onFilesUnavailable,
}: {
  state: "none" | "rationale" | "sources" | "denied";
  onClose: () => void;
  onAllowAccess: () => void;
  onOpenSettings: () => void;
  onPick: (source: "library" | "camera") => void;
  onFilesUnavailable: () => void;
}) {
  const visible = state !== "none";
  const title =
    state === "sources"
      ? "Add media"
      : state === "none"
        ? undefined
        : "Allow Neo to select apartment photos, videos and private inspection evidence.";

  return (
    <FlowSheet visible={visible} title={title} onClose={onClose}>
      {state === "sources" ? (
        <View className="mt-4 overflow-hidden rounded-lg border border-border">
          <SourceRow icon="camera" label="Camera" onPress={() => onPick("camera")} first />
          <SourceRow icon="library" label="Photo library" onPress={() => onPick("library")} />
          <SourceRow icon="files" label="Files" onPress={onFilesUnavailable} />
        </View>
      ) : (
        <View className="mt-4 overflow-hidden rounded-lg border border-border">
          <SourceRow icon="camera" label="Camera" first />
          <SourceRow icon="library" label="Photo library" />
          <SourceRow icon="files" label="Files" />
        </View>
      )}

      {state !== "sources" ? (
        <>
          <View className="mt-3 flex-row items-start gap-3 rounded-lg bg-lavender-soft p-4">
            <Icon name="lock" size={20} tone="accent" />
            <Text variant="caption" className="flex-1">
              Neo only uses media you choose. Draft media stays private.
            </Text>
          </View>
          {state === "denied" ? (
            <View className="mt-3">
              <FlowAlert tone="neutral" message="Access is off for Neo in Settings." />
            </View>
          ) : null}
        </>
      ) : null}

      <View className="mb-2 mt-5 gap-3">
        {state === "rationale" ? (
          <>
            <FlowButton title="Allow access" onPress={onAllowAccess} />
            <FlowButton title="Not now" variant="secondary" onPress={onClose} />
          </>
        ) : state === "denied" ? (
          <>
            <FlowButton title="Open Settings" onPress={onOpenSettings} />
            <FlowButton title="Not now" variant="secondary" onPress={onClose} />
          </>
        ) : (
          <FlowButton title="Not now" variant="secondary" onPress={onClose} />
        )}
      </View>
    </FlowSheet>
  );
}

function SourceRow({
  icon,
  label,
  onPress,
  first,
}: {
  icon: "camera" | "library" | "files";
  label: string;
  onPress?: () => void;
  first?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={!onPress}
      className={`min-h-[60px] flex-row items-center gap-3.5 px-4 py-2.5 active:bg-surface-muted ${first ? "" : "border-t border-border"}`}
    >
      <View className="size-11 items-center justify-center rounded-md bg-lavender-soft">
        <FlowIcon name={icon} size={22} tone="accent" />
      </View>
      <Text variant="subtitle" className="flex-1">
        {label}
      </Text>
      <Icon name="chevronRight" size={20} tone="subtle" />
    </Pressable>
  );
}

/** The service's own cadence wording; the app's helper returns "Yearly". */
function feeCadenceLabel(cadence: "one_time" | "monthly" | "annual" | "unknown"): string {
  if (cadence === "one_time") return "One-off";
  if (cadence === "monthly") return "Monthly";
  if (cadence === "annual") return "Annual";
  return "Not stated";
}
