import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { LoadError } from "@/components/load-error";
import { Icon, Skeleton, Text } from "@/components/ui";
import {
  HomesMapView,
  homesSaveListingLocation,
  useHomesListingLocation,
  type HomesMapCoordinate,
} from "@/features/homes/maps-details";

import { CONNECTION_MESSAGE, Field, FlowAlert, FlowButton, flowErrorMessage, ScreenFooter } from "./bits";

/**
 * The private pin for one listing. Renters only ever see the public area; the
 * exact coordinates stay on the owner's side.
 */
export function LocationView({ listingId }: { listingId?: string }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const location = useHomesListingLocation(listingId);
  const [pin, setPin] = useState<HomesMapCoordinate | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);

  const projection = location.data;
  const existingPin = projection?.ownerDraftPinPreview ?? null;
  const center: HomesMapCoordinate =
    pin ?? existingPin ?? projection?.publicSafeViewport.approximateCenter ?? { latitude: 9.0765, longitude: 7.3986 };
  const marker = pin ?? existingPin;
  const canSave = !!(pin || existingPin);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/listings" as never);
  };

  const save = async () => {
    if (!listingId || !projection) return;
    if (!pin && !existingPin) return;
    setSaving(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const target = pin ?? existingPin;
      await homesSaveListingLocation({
        listingId,
        expectedVersion: projection.version,
        ...(projection.areaLabel ? { areaLabel: projection.areaLabel } : {}),
        ...(target ? { canonicalPin: { latitude: target.latitude, longitude: target.longitude, source: "whatsapp_pinned_location" as const } } : {}),
      });
      await location.refresh();
      setNotice("Location saved. Renters see the public area, never the address.");
    } catch (cause) {
      setFailure(flowErrorMessage(cause, "We couldn't save this location. Try again in a moment."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never" contentContainerClassName="pb-6">
        <View className="relative">
          {location.loading && !projection ? (
            <Skeleton className="w-full" style={{ height: 420 }} />
          ) : (
            <HomesMapView
              center={center}
              marker={marker}
              onPress={(coordinate) => {
                setPin(coordinate);
                setFailure(undefined);
              }}
              attribution="© OpenStreetMap contributors"
              accessibilityLabel="Map with your private pin"
              style={{ height: 420, borderRadius: 0 }}
              className="w-full"
            />
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            hitSlop={6}
            onPress={back}
            className="absolute left-5 size-11 items-center justify-center rounded-full bg-glass active:opacity-70"
            style={{ top: insets.top + 8 }}
          >
            <Icon name="arrowLeft" size={22} />
          </Pressable>
          <View className="absolute right-5" style={{ top: insets.top + 8 }}>
            <FlowButton
              title="Current location"
              variant="secondary"
              size="sm"
              flowIcon="currentLocation"
              className="shadow-raised"
              onPress={() => setNotice("Current location isn't available in this build. Tap the map to drop the pin.")}
            />
          </View>
        </View>

        {failure || (location.error && !projection) ? (
          <View className="px-5 pt-4">
            <FlowAlert
              tone="danger"
              message={failure ?? CONNECTION_MESSAGE}
              onDismiss={() => {
                if (failure) setFailure(undefined);
                else void location.refresh();
              }}
            />
          </View>
        ) : null}
        {notice ? (
          <View className="px-5 pt-4">
            <FlowAlert tone="neutral" message={notice} onDismiss={() => setNotice(undefined)} />
          </View>
        ) : null}

        <View className="mt-5 px-5">
          <Text variant="heading" accessibilityRole="header">
            Pin the exact home
          </Text>
          <Text tone="muted" className="mt-2">
            The pin is private. Renters see the public area only.
          </Text>
        </View>

        <View className="mt-5 px-5">
          <Field
            label="Public area"
            icon="marker"
            value={projection?.areaLabel ?? ""}
            editable={false}
            placeholder={projection ? "" : "Not set"}
            disabled={saving}
          />
          {!projection?.areaLabel && projection ? (
            <View className="mt-3 flex-row items-center gap-1.5">
              <Icon name="warning" size={16} tone="muted" />
              <Text variant="caption" tone="muted">
                Add a public area in step 6 so renters know the neighbourhood.
              </Text>
            </View>
          ) : null}
        </View>

        {location.error && !projection ? (
          <LoadError error={location.error} subject="the property location" onRetry={() => void location.refresh()} className="mt-8" />
        ) : null}
      </ScrollView>

      <ScreenFooter showNote={false}>
        <FlowButton title="Save location" loading={saving} disabled={!canSave} onPress={() => void save()} />
      </ScreenFooter>
    </View>
  );
}
