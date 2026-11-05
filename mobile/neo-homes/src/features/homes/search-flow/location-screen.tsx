import { RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ListGroup, ListRow } from "@/components/homes/handoff";
import { Button, Icon, Skeleton, Text } from "@/components/ui";
import { HomesMapView } from "@/features/homes/maps-details";
import type { HomesMapCoordinate, HomesTravelMode } from "@/features/homes/maps-details";

import { formatRelativeTime } from "./format";
import {
  BottomBar,
  Card,
  Field,
  HandoffChip,
  NavBack,
  Notice,
  PageHeading,
  SectionLabel,
  Segments,
  Sheet,
} from "./ui";

const DISTANCE_CHOICES = [1, 3, 5, 10] as const;
const MODE_OPTIONS: { value: HomesTravelMode; label: string }[] = [
  { value: "driving", label: "Driving" },
  { value: "walking", label: "Walking" },
  { value: "transit", label: "Transit" },
];

function modeOptions(supported?: HomesTravelMode[]) {
  if (!supported?.length) return MODE_OPTIONS;
  return MODE_OPTIONS.filter((option) => supported.includes(option.value));
}

const PRIVACY_COPY = "Your pin is private. Listings show an area, never your exact place.";

/** Location and distance for a search: public area, private pin, radius, travel. */
export function LocationDistanceScreen({
  areaLabel,
  hasPin,
  pin,
  viewportCenter,
  privacyRadiusMeters,
  maxDistanceKm,
  providerName,
  providerUnavailable,
  updatedAt,
  supportedModes,
  tileAttribution,
  loading,
  error,
  notice,
  saved,
  saving,
  selectedDistanceKm,
  selectedMode,
  minutes,
  onSelectDistance,
  onSelectMode,
  onChangeMinutes,
  onDismissSaved,
  onDismissError,
  onDismissNotice,
  onClear,
  onSave,
  onOpenPicker,
  onBack,
  onRetry,
  refreshing,
  onRefresh,
  canSave = true,
}: {
  areaLabel: string | null;
  hasPin: boolean;
  pin: HomesMapCoordinate | null;
  viewportCenter: HomesMapCoordinate;
  privacyRadiusMeters: number | null;
  maxDistanceKm: number | null;
  providerName: string | null;
  providerUnavailable: boolean;
  updatedAt: string | null;
  supportedModes?: HomesTravelMode[];
  tileAttribution?: string;
  loading: boolean;
  error?: string;
  notice?: string;
  saved: boolean;
  saving: boolean;
  selectedDistanceKm?: number;
  selectedMode: HomesTravelMode;
  minutes: string;
  onSelectDistance: (value: number) => void;
  onSelectMode: (mode: HomesTravelMode) => void;
  onChangeMinutes: (value: string) => void;
  onDismissSaved: () => void;
  onDismissError: () => void;
  onDismissNotice: () => void;
  onClear: () => void;
  onSave: () => void;
  onOpenPicker: () => void;
  onBack: () => void;
  onRetry: () => void;
  refreshing: boolean;
  onRefresh: () => void;
  canSave?: boolean;
}) {
  const choices: number[] =
    maxDistanceKm !== null && !DISTANCE_CHOICES.includes(maxDistanceKm as (typeof DISTANCE_CHOICES)[number])
      ? [...DISTANCE_CHOICES, maxDistanceKm]
      : [...DISTANCE_CHOICES];

  return (
    <View className="flex-1 bg-surface">
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-2 pb-10"
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        <View className="flex-row">
          <NavBack onPress={onBack} />
        </View>

        {error ? (
          <Notice tone="danger" message={error} action={{ label: "Try again", onPress: onRetry }} onDismiss={onDismissError} />
        ) : null}
        {saved ? <Notice tone="success" title="Saved" onDismiss={onDismissSaved} /> : null}
        {notice ? <Notice tone="success" message={notice} onDismiss={onDismissNotice} /> : null}
        {providerUnavailable ? <Notice tone="info" message="Real route time is unavailable from this provider." /> : null}

        <PageHeading title="Location and distance" />

        {loading && !areaLabel ? (
          <View className="gap-6">
            <ListGroup>
              <View className="flex-row gap-3.5 px-4 py-3.5">
                <Skeleton className="size-11 rounded-lg" />
                <View className="flex-1 gap-2">
                  <Skeleton className="h-3.5 w-3/5 rounded-sm" />
                  <Skeleton className="h-3 w-2/5 rounded-sm" />
                </View>
              </View>
              <View className="flex-row gap-3.5 border-t border-border px-4 py-3.5">
                <Skeleton className="size-11 rounded-lg" />
                <View className="flex-1 gap-2">
                  <Skeleton className="h-3.5 w-3/5 rounded-sm" />
                  <Skeleton className="h-3 w-2/5 rounded-sm" />
                </View>
              </View>
            </ListGroup>
            <View className="gap-3">
              <Skeleton className="h-4 w-24 rounded-sm" />
              <View className="flex-row gap-2">
                <Skeleton className="h-11 w-14 rounded-sm" />
                <Skeleton className="h-11 w-14 rounded-sm" />
                <Skeleton className="h-11 w-14 rounded-sm" />
              </View>
            </View>
            <Skeleton className="h-11 w-full rounded-md" />
          </View>
        ) : (
          <>
            <ListGroup>
              <ListRow
                icon="marker"
                title="Public area"
                subtitle={areaLabel ?? "No area chosen yet"}
                first
                onPress={onOpenPicker}
              />
              {hasPin ? (
                <ListRow
                  title="Private pin"
                  subtitle={PRIVACY_COPY}
                  leading={
                    <View className="h-11 w-14 overflow-hidden rounded-md">
                      <HomesMapView
                        center={pin ?? viewportCenter}
                        marker={pin ?? viewportCenter}
                        privacyRadiusMeters={privacyRadiusMeters}
                        attribution={tileAttribution}
                        controls={false}
                        showAttribution={false}
                        className="h-11 w-14"
                        style={{ borderRadius: 8 }}
                      />
                    </View>
                  }
                  onPress={onOpenPicker}
                />
              ) : (
                <ListRow
                  title="Where should we look?"
                  subtitle={PRIVACY_COPY}
                  leading={
                    <View className="size-11 items-center justify-center rounded-md bg-lavender-soft">
                      <Icon name="pin" size={22} tone="accent" />
                    </View>
                  }
                  onPress={onOpenPicker}
                />
              )}
            </ListGroup>

            <View className="gap-2">
              <SectionLabel>Distance</SectionLabel>
              <View className="flex-row flex-wrap gap-2">
                {choices.map((value) => (
                  <HandoffChip
                    key={value}
                    label={`${value} km`}
                    selected={selectedDistanceKm === value}
                    onPress={saving ? undefined : () => onSelectDistance(value)}
                  />
                ))}
              </View>
            </View>

            <View className="gap-2">
              <SectionLabel>Travel mode</SectionLabel>
              <Segments
                options={modeOptions(supportedModes)}
                value={selectedMode}
                onChange={onSelectMode}
                disabled={providerUnavailable || saving}
              />
            </View>

            <Field
              label="Maximum travel time (optional)"
              value={minutes}
              onChangeText={onChangeMinutes}
              placeholder="30"
              suffix="min"
              keyboardType="number-pad"
              disabled={providerUnavailable || saving}
            />

            <Card variant="muted">
              <View className="gap-1">
                <Text variant="label" className="font-jakarta-semibold">
                  Straight-line distance vs real route time
                </Text>
                <Text variant="caption" tone="muted">
                  Provider: {providerName ?? "No routing provider"} ·{" "}
                  {providerUnavailable ? "Unavailable" : `Updated ${formatRelativeTime(updatedAt)}`}
                </Text>
              </View>
            </Card>
          </>
        )}
      </ScrollView>

      <BottomBar>
        <View className="gap-3">
          <Button title="Save" loading={saving} disabled={saving || !canSave} onPress={onSave} />
          <Button title="Clear" variant="secondary" disabled={saving} onPress={onClear} />
        </View>
      </BottomBar>
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* Picker                                                              */
/* ------------------------------------------------------------------ */

export function LocationPickerScreen({
  center,
  pin,
  privacyRadiusMeters,
  viewportCenter,
  tileAttribution,
  selectedRadius,
  saving,
  error,
  notice,
  choosingArea,
  areas,
  selectedAreaLabel,
  publicAreaSearch,
  onPressMap,
  onSelectRadius,
  onUseLocation,
  onStartChooseArea,
  onUseMap,
  onSelectArea,
  onDismissError,
  onDismissNotice,
  onBack,
}: {
  center: HomesMapCoordinate;
  pin: HomesMapCoordinate | null;
  privacyRadiusMeters: number | null;
  viewportCenter: HomesMapCoordinate;
  tileAttribution?: string;
  selectedRadius: number;
  saving: boolean;
  error?: string;
  notice?: string;
  choosingArea: boolean;
  areas: { id: string; label: string }[];
  selectedAreaLabel: string | null;
  publicAreaSearch?: import("react").ReactNode;
  onPressMap: (coordinate: HomesMapCoordinate) => void;
  onSelectRadius: (value: number) => void;
  onUseLocation: () => void;
  onStartChooseArea: () => void;
  onUseMap: () => void;
  onSelectArea: (area: { id: string; label: string }) => void;
  onDismissError: () => void;
  onDismissNotice: () => void;
  onBack: () => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <View className="flex-1 bg-surface">
      <HomesMapView
        center={center}
        marker={pin ?? viewportCenter}
        privacyRadiusMeters={pin ? null : privacyRadiusMeters}
        onPress={onPressMap}
        attribution={tileAttribution}
        controls={false}
        className="absolute inset-0"
        style={{ borderRadius: 0 }}
        accessibilityLabel="Map to drop your private reference pin"
      />
      <View style={{ paddingTop: insets.top + 8 }} className="px-5">
        <View className="flex-row">
          <NavBack onPress={onBack} overlay topInset={false} accessibilityLabel="Back" />
        </View>
      </View>

      <Sheet scrim={false}>
        {error ? <Notice tone="danger" message={error} onDismiss={onDismissError} className="mb-4" /> : null}
        {notice ? <Notice tone="info" message={notice} onDismiss={onDismissNotice} className="mb-4" /> : null}

        {choosingArea ? (
          <>
            <Text variant="title" accessibilityRole="header">Choose an area</Text>
            <Text tone="muted" className="mt-2">
              Public areas only. Nothing about your exact place is shared.
            </Text>
            <View className="mt-4">{publicAreaSearch}</View>
            <View className="mt-4 flex-row flex-wrap gap-2">
              {areas.length === 0 ? (
                <Text variant="caption" tone="muted">
                  No public areas are available yet. Drop a private pin instead.
                </Text>
              ) : (
                areas.map((area) => (
                  <HandoffChip
                    key={area.id}
                    label={area.label}
                    selected={selectedAreaLabel?.toLowerCase() === area.label.toLowerCase()}
                    onPress={saving ? undefined : () => onSelectArea(area)}
                  />
                ))
              )}
            </View>
            <View className="mt-6">
              <Button title="Use the map instead" variant="secondary" disabled={saving} onPress={onUseMap} />
            </View>
          </>
        ) : (
          <>
            <Text variant="title" accessibilityRole="header">Where should we look?</Text>
            <Text tone="muted" className="mt-2">
              Your pin is private. Listings show an area, never your exact place.
            </Text>
            <View className="mt-4 flex-row flex-wrap gap-2">
              {DISTANCE_CHOICES.map((value) => (
                <HandoffChip
                  key={value}
                  label={`${value} km`}
                  selected={selectedRadius === value}
                  onPress={saving ? undefined : () => onSelectRadius(value)}
                />
              ))}
            </View>
            <View className="mt-6 gap-3">
              <Button title="Use this location" loading={saving} disabled={saving} onPress={onUseLocation} />
              <Button title="Choose an area instead" variant="secondary" onPress={onStartChooseArea} disabled={saving} />
            </View>
          </>
        )}
      </Sheet>
    </View>
  );
}
