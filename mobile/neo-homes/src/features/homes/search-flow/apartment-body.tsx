import { RentalCostBreakdownView } from "@/features/homes/rental-costs/cost-breakdown";
import { Image } from "expo-image";
import { useState } from "react";
import { Linking, Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Pill } from "@/components/homes/handoff";
import { Button, Icon, Skeleton, Text } from "@/components/ui";
import {
  homesFormatNaira,
  homesFormatDistanceKm,
  homesFormatDuration,
  homesFormatObservedAt,
  homesPrepareMedia,
  homesTravelModeLabel,
  HomesMapView,
  type HomesRoutesByMode,
  type Loadable,
} from "@/features/homes/maps-details";
import type {
  HomesApartmentCoreProjection,
  HomesApprovedMediaProjection,
  HomesNearbyAmenitiesResult,
  HomesTravelMode,
} from "@/features/homes/maps-details/types";

import { formatDateShort, formatNaira, formatRentPeriodWord } from "./format";
import { Card, KeyValueRow, NoMediaBlock, Notice, SectionLabel, Segments, TextAction } from "./ui";

const MODES: HomesTravelMode[] = ["driving", "walking", "transit"];

function priceOf(detail: HomesApartmentCoreProjection): { amount: number; period: string } {
  const rent = detail.costs.rentUpfront;
  if (rent) {
    const perPeriod = Math.round(rent.amountMinorUnits / Math.max(1, rent.periods));
    return { amount: perPeriod, period: formatRentPeriodWord(rent.period) };
  }
  return { amount: detail.costs.knownUpfrontMinorUnits, period: "" };
}

function otherFeesOf(detail: HomesApartmentCoreProjection): number {
  return detail.costs.fees.reduce((total, fee) => total + fee.amountMinorUnits, 0);
}

/* ------------------------------------------------------------------ */
/* Gallery                                                             */
/* ------------------------------------------------------------------ */

function Gallery({ detail }: { detail: HomesApartmentCoreProjection }) {
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [prepared, setPrepared] = useState<Record<string, HomesApprovedMediaProjection[]>>({});
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [failure, setFailure] = useState<string>();
  const [index, setIndex] = useState(0);

  const media = detail.approvedMedia.flatMap((item) => prepared[item.id] ?? [item]);

  const loadMedia = async (mediaId: string) => {
    setLoadingId(mediaId);
    setFailure(undefined);
    try {
      const result = await homesPrepareMedia(detail.matchId, mediaId);
      setPrepared((current) => ({ ...current, [mediaId]: result.media }));
    } catch {
      setFailure("This photo could not load. Refresh the apartment and try again.");
    } finally {
      setLoadingId(null);
    }
  };

  if (detail.approvedMedia.length === 0) {
    return (
      <View style={{ paddingTop: insets.top }}>
        <NoMediaBlock className="w-full" style={{ aspectRatio: 16 / 10 }} message="Photos not approved yet." />
      </View>
    );
  }

  return (
    <View className="relative" style={{ paddingTop: insets.top }}>
      <ScrollView
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={(event) => {
          const page = Math.round(event.nativeEvent.contentOffset.x / Math.max(1, width));
          setIndex(page);
        }}
      >
        {media.map((item) => (
          <View key={item.id} style={{ width, aspectRatio: 16 / 10 }} className="items-center justify-center bg-surface-muted">
            {item.signedUrl && item.mediaType === "photo" ? (
              <Image
                accessibilityLabel={item.roomLabel ?? "Approved apartment photo"}
                source={{ uri: item.signedUrl }}
                style={{ width: "100%", height: "100%" }}
                contentFit="cover"
                transition={120}
                cachePolicy="none"
              />
            ) : item.signedUrl && item.mediaType === "video" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Play approved walkthrough"
                onPress={() => void Linking.openURL(item.signedUrl!)}
                className="items-center justify-center gap-2"
              >
                <Icon name="arrowUpRight" size={28} tone="ink" />
                <Text variant="label">Play approved walkthrough</Text>
              </Pressable>
            ) : (
              <View className="items-center justify-center gap-3 px-6">
                <Icon name="listings" size={28} tone="subtle" />
                <Text variant="caption" tone="muted" className="text-center">
                  {item.mediaType === "video" ? "An approved walkthrough is available." : "An approved photo is available."}
                </Text>
                <Button
                  title="Load approved photo"
                  variant="secondary"
                  size="sm"
                  loading={loadingId === item.id}
                  disabled={loadingId !== null}
                  onPress={() => void loadMedia(item.id)}
                />
              </View>
            )}
          </View>
        ))}
      </ScrollView>

      <View pointerEvents="none" className="absolute inset-x-0 bottom-0 h-20 bg-ink/20" />
      <View pointerEvents="none" className="absolute bottom-3 left-3 flex-row items-center gap-1.5 rounded-sm bg-surface px-2 py-1">
        <Icon name="listings" size={14} tone="ink" />
        <Text variant="footnote">Photo slot · licensed apartment photo</Text>
      </View>
      {media.length > 1 ? (
        <View className="absolute inset-x-0 bottom-16 flex-row justify-center gap-2">
          {media.map((item, dotIndex) => (
            <View
              key={`${item.id}-dot`}
              className={
                dotIndex === index
                  ? "h-2 w-6 rounded-full bg-lavender"
                  : "size-2 rounded-full bg-surface/70"
              }
            />
          ))}
        </View>
      ) : null}
      {failure ? <Notice tone="danger" message={failure} className="mx-5 mt-3" onDismiss={() => setFailure(undefined)} /> : null}
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* Travel: both parts arrive after the page                            */
/* ------------------------------------------------------------------ */

const UNSEEN = { "aria-hidden": true, accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" } as const;
const PLACES_UNAVAILABLE = "Nearby places are not available.";

/**
 * The longest message, unseen, holds the room, so an answer that arrives late
 * moves nothing below it, at any width or text size.
 */
function NearbyPlaces({ places }: { places: Loadable<HomesNearbyAmenitiesResult> }) {
  return (
    <View>
      <View {...UNSEEN} className="min-h-11 flex-row items-center gap-3 px-5 opacity-0">
        <Text variant="caption" className="flex-1">{PLACES_UNAVAILABLE}</Text>
        <Text variant="button">Try again</Text>
      </View>
      <View className="absolute inset-0 justify-center"><PlacesRow places={places} /></View>
    </View>
  );
}

function PlacesRow({ places }: { places: Loadable<HomesNearbyAmenitiesResult> }) {
  const status = places.data?.status;
  const items = places.data?.items.slice(0, 6) ?? [];
  const failed = !!places.error || !status || status === "unavailable" || status === "provider_error";

  if (items.length > 0) {
    return (
      <ScrollView key={String(failed)} horizontal showsHorizontalScrollIndicator={false} contentContainerClassName="items-center gap-2 px-5">
        {failed ? (
          <>
            <Text variant="caption" tone="danger" accessibilityLiveRegion="polite">Reload failed. Older places:</Text>
            <TextAction title="Try again" onPress={() => void places.refresh()} />
          </>
        ) : null}
        {items.map((item) => (
          <View key={item.id} className="h-8 justify-center rounded-sm bg-surface-muted px-2.5">
            <Text variant="caption">{item.name}</Text>
          </View>
        ))}
      </ScrollView>
    );
  }
  if (failed && places.loading) {
    return (
      <View accessible accessibilityLabel="Loading nearby places" accessibilityState={{ busy: true }} className="flex-row items-center gap-2 px-5">
        <Skeleton className="h-8 w-24 rounded-sm" />
        <Skeleton className="h-8 w-32 rounded-sm" />
        <Skeleton className="h-8 w-20 rounded-sm" />
      </View>
    );
  }
  return (
    <View className="flex-row items-center justify-between gap-3 px-5">
      <Text variant="caption" tone="muted" className="flex-1" accessibilityLiveRegion="polite">
        {places.error || !status ? "Nearby places did not load."
          : failed ? PLACES_UNAVAILABLE
            : status === "missing_coordinates" ? "Nearby places are not known yet."
              : "No nearby places were found."}
      </Text>
      {failed ? <TextAction title="Try again" onPress={() => void places.refresh()} /> : null}
    </View>
  );
}

const PROVIDER_ERROR = "Real route time is unavailable from this provider.";
const LONGEST_DURATION = "100 hr 59 min";
const LONGEST_OBSERVED = "Reload failed. Observed 28 March, 08:48";

function routeMessage(routes: Loadable<HomesRoutesByMode>, mode: HomesTravelMode): string {
  const estimate = routes.data?.[mode];
  if (!estimate) return routes.loading ? "Checking the route…" : "The route did not load.";
  if (estimate.status === "ok" && estimate.routeDistanceKm !== null) {
    return `${homesFormatDistanceKm(estimate.routeDistanceKm)} by ${homesTravelModeLabel(mode).toLowerCase()}, about ${homesFormatDuration(estimate.durationMinutes)}.`;
  }
  if (estimate.status === "missing_coordinates") return "No travel evidence is recorded yet.";
  if (estimate.status === "provider_error") return PROVIDER_ERROR;
  return "Real route time is unavailable for this mode.";
}

/* ------------------------------------------------------------------ */
/* Body                                                                */
/* ------------------------------------------------------------------ */

export function ApartmentBody({
  detail,
  routes,
  places,
  mode,
  onChangeMode,
  tileAttribution,
  onRefreshTravel,
  refreshingTravel,
}: {
  detail: HomesApartmentCoreProjection;
  routes: Loadable<HomesRoutesByMode>;
  places: Loadable<HomesNearbyAmenitiesResult>;
  mode: HomesTravelMode;
  onChangeMode?: (mode: HomesTravelMode) => void;
  tileAttribution?: string;
  onRefreshTravel?: () => void;
  refreshingTravel?: boolean;
}) {
  const price = priceOf(detail);
  const estimate = routes.data?.[mode];
  const checkingRoute = !estimate && routes.loading;
  const available = formatDateShort(detail.availableFrom);
  const providerError = estimate?.status === "provider_error";
  const interested = detail.matchStatus === "interested" || detail.matchStatus === "introduced";

  return (
    <View className="gap-6">
      <Gallery detail={detail} />

      <View className="gap-3 px-5">
        <Text variant="heading" accessibilityRole="header">
          {detail.apartmentType} · {detail.areaLabel}
        </Text>
        <View className="flex-row items-baseline gap-1.5">
          <Text variant="stat" className="tabular-nums">{formatNaira(price.amount)}</Text>
          {price.period ? <Text variant="caption" tone="muted">{price.period}</Text> : null}
        </View>
        <Text variant="body">{available ? `Available ${available}` : "Availability is not confirmed"}</Text>
        <View className="flex-row items-center gap-2">
          <Icon name="lock" size={16} tone="ink" />
          <Text variant="caption" className="flex-1">Exact addresses and contacts stay private.</Text>
        </View>
        {interested ? <Pill label="Request sent" tone="info" icon="send" /> : null}
      </View>

      <View className="px-5">
        <Card>
          {detail.costs.rentalCosts ? <RentalCostBreakdownView costs={detail.costs.rentalCosts} thankYou={detail.moverThankYou} /> : <>
          <Text variant="label" className="font-jakarta-semibold">Costs are supplier-reported</Text>
          <View className="mt-2">
            <KeyValueRow
              first
              label="Rent"
              value={
                detail.costs.rentUpfront
                  ? `${formatNaira(detail.costs.rentUpfront.amountMinorUnits)} for ${detail.costs.rentUpfront.periods} ${detail.costs.rentUpfront.period === "monthly" ? "month" : "year"}${detail.costs.rentUpfront.periods === 1 ? "" : "s"}`
                  : "Not confirmed"
              }
            />
            <KeyValueRow
              label="Other fees"
              value={detail.costs.fees.length > 0 ? formatNaira(otherFeesOf(detail)) : "Not confirmed"}
            />
            <KeyValueRow
              label={detail.costs.complete ? "Total package" : "Total package not confirmed"}
              value={`${formatNaira(detail.costs.knownUpfrontMinorUnits)}${detail.costs.complete ? "" : " · incomplete"}`}
            />
          </View>
          <Text variant="footnote" tone="muted" className="mt-2">{detail.costNarrative}</Text></>}
        </Card>
      </View>

      <NearbyPlaces places={places} />

      <View className="px-5">
        <Card style={{ padding: 0, overflow: "hidden" }}>
          <HomesMapView
            center={detail.publicLocationViewport.approximateCenter}
            marker={detail.publicLocationViewport.approximateCenter}
            privacyRadiusMeters={detail.publicLocationViewport.privacyRadiusMeters}
            attribution={tileAttribution}
            controls={false}
            showAttribution={false}
            className="h-40 w-full"
            style={{ borderRadius: 16 }}
            accessibilityLabel={`Map of ${detail.publicLocationViewport.areaLabel}`}
          />
          <View className="p-4">
            <Text variant="label" className="font-jakarta-semibold">{detail.publicLocationViewport.areaLabel}</Text>
            <Text variant="caption" tone="muted" className="mt-1">{detail.publicLocationViewport.privacyNotice}</Text>
          </View>
        </Card>
      </View>

      <View className="gap-3 px-5">
        <SectionLabel>Distance</SectionLabel>
        <Segments
          options={MODES.map((value) => ({ value, label: homesTravelModeLabel(value) }))}
          value={mode}
          onChange={(next) => onChangeMode?.(next)}
          disabled={providerError}
        />
        <View className="flex-row items-start justify-between gap-3">
          {/* The longest answer, unseen, holds the room, and the action beside it takes no width from it, so the photos below never move. */}
          <View className="w-1/2 shrink-0">
            <View {...UNSEEN} className="opacity-0">
              <Text variant="body" className="font-jakarta-medium">{LONGEST_DURATION}</Text>
              <Text variant="footnote" className="mt-1">{PROVIDER_ERROR}</Text>
              <Text variant="footnote" className="mt-1">{LONGEST_OBSERVED}</Text>
            </View>
            <View className="absolute inset-x-0 top-0">
              {checkingRoute ? <Skeleton className="my-1 h-4 w-16 rounded-sm" /> : (
                <Text variant="body" className="font-jakarta-medium">
                  {estimate?.status === "ok" ? homesFormatDuration(estimate.durationMinutes) : "—"}
                </Text>
              )}
              <Text variant="footnote" tone={providerError ? "danger" : "muted"} className="mt-1" accessibilityLiveRegion="polite">
                {routeMessage(routes, mode)}
              </Text>
              {estimate ? (
                <Text variant="footnote" tone={routes.error ? "danger" : "subtle"} className="mt-1" accessibilityLiveRegion="polite">
                  {`${routes.error ? "Reload failed. " : ""}${homesFormatObservedAt(estimate.observedAt)}`}
                </Text>
              ) : null}
            </View>
          </View>
          <View className="flex-1 items-end">
            {(estimate || checkingRoute) && !routes.error ? (
              <TextAction
                title="Refresh travel evidence"
                onPress={() => onRefreshTravel?.()}
                disabled={refreshingTravel || checkingRoute}
              />
            ) : (
              <TextAction title="Try again" onPress={() => void routes.refresh()} />
            )}
          </View>
        </View>
      </View>

      <View className="gap-2 px-5">
        <SectionLabel>Photos and walkthrough</SectionLabel>
        {detail.approvedMedia.length === 0 ? (
          <NoMediaBlock className="h-30 rounded-lg" />
        ) : (
          <View className="flex-row flex-wrap gap-2">
            {detail.approvedMedia.map((item) => (
              <View key={item.id} className="overflow-hidden rounded-md bg-surface-muted" style={{ width: "48%", aspectRatio: 1 }}>
                {item.signedUrl && item.mediaType === "photo" ? (
                  <Image
                    accessibilityLabel={item.roomLabel ?? "Approved apartment photo"}
                    source={{ uri: item.signedUrl }}
                    style={{ width: "100%", height: "100%" }}
                    contentFit="cover"
                    transition={120}
                    cachePolicy="none"
                  />
                ) : (
                  <View className="flex-1 items-center justify-center px-3">
                    <Icon name="listings" size={20} tone="subtle" />
                    <Text variant="footnote" tone="muted" className="mt-1 text-center" numberOfLines={2}>
                      {item.roomLabel ?? "Approved photo"}
                    </Text>
                  </View>
                )}
              </View>
            ))}
          </View>
        )}
      </View>
    </View>
  );
}

export function apartmentTitle(detail: HomesApartmentCoreProjection): string {
  return `${detail.apartmentType} · ${detail.areaLabel}`;
}

export function apartmentPriceLine(detail: HomesApartmentCoreProjection): string {
  const price = priceOf(detail);
  return `${homesFormatNaira(price.amount)}${price.period ? ` ${price.period}` : ""}`;
}
