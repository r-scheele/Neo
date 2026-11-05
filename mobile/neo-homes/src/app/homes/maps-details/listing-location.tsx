import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { LoadError } from "@/components/load-error";
import { Alert, Button, IconButton, Skeleton, Text, TextField } from "@/components/ui";
import {
  HomesAreaPicker,
  HomesMapView,
  HomesPlaceSearch,
  homesSaveListingLocation,
  useHomesAreaCatalog,
  useHomesListingLocation,
  useHomesMapsConfig,
} from "@/features/homes/maps-details";
import type { HomesMapCoordinate } from "@/features/homes/maps-details";

/**
 * The property location.
 *
 * The owner pins the home exactly, but the public label stays a neighbourhood
 * or district. Renters only ever see the area.
 */
export default function HomesListingLocationScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ listingId?: string }>();
  const listingId = typeof params.listingId === "string" ? params.listingId : undefined;

  const config = useHomesMapsConfig();
  const catalog = useHomesAreaCatalog();
  const location = useHomesListingLocation(listingId);

  const [browseCenter, setBrowseCenter] = useState<HomesMapCoordinate | null>(null);
  const [pin, setPin] = useState<HomesMapCoordinate | null>(null);
  const [areaLabel, setAreaLabel] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const projection = location.data;
  const existingPin = projection?.ownerDraftPinPreview ?? null;
  const viewport = projection?.publicSafeViewport;
  const center = browseCenter ?? pin ?? existingPin ?? viewport?.approximateCenter ?? { latitude: 9.0765, longitude: 7.3986 };
  const marker = pin ?? existingPin ?? viewport?.approximateCenter ?? null;

  const save = async () => {
    if (!listingId || !projection) return;
    if (!pin && !areaLabel) {
      setFailure("Choose a public area or drop the property pin first.");
      return;
    }
    setSaving(true);
    setFailure(null);
    try {
      await homesSaveListingLocation({
        listingId,
        expectedVersion: projection.version,
        ...(areaLabel ? { areaLabel } : {}),
        ...(pin ? { canonicalPin: { latitude: pin.latitude, longitude: pin.longitude, source: "whatsapp_pinned_location" as const } } : {}),
      });
      await location.refresh();
      setNotice("Property location saved. Renters see the public area, never the address.");
    } catch (error) {
      setFailure((error as Error).message);
    } finally {
      setSaving(false);
    }
  };

  if (location.error && !location.data) {
    return (
      <View className="flex-1 justify-center bg-surface">
        <LoadError error={location.error} subject="the property location" onRetry={() => void location.refresh()} />
      </View>
    );
  }

  return (
    <ScrollView
      refreshControl={<RefreshControl refreshing={location.loading && !!location.data} onRefresh={() => void location.refresh()} />}
      className="flex-1 bg-surface"
      contentContainerClassName="gap-4 px-4 pt-2 pb-8"
      style={{ marginTop: insets.top, marginBottom: insets.bottom }}
      contentInsetAdjustmentBehavior="never"
    >
      <View className="flex-row items-center justify-between">
        <Text variant="headline" accessibilityRole="header">Property location</Text>
        <IconButton icon="close" accessibilityLabel="Close" onPress={() => router.back()} />
      </View>

      {location.error && <Alert message={location.error.message} tone="danger" />}
      {!!notice && <Alert message={notice} tone="success" onDismiss={() => setNotice(null)} />}
      {!!failure && <Alert message={failure} tone="danger" onDismiss={() => setFailure(null)} />}

      {catalog.error && <Alert message={catalog.error.message} tone="danger" />}
      {!projection ? (
        <Skeleton className="h-64 w-full rounded-3xl" />
      ) : (
        <>
          <Text variant="body" tone="muted">
            Drop the exact pin of the home, then name the public area renters will see. A street address is not allowed as a public label.
          </Text>

          <HomesPlaceSearch initialQuery={projection.areaLabel ?? ""} onSelect={setBrowseCenter} />

          <HomesMapView
            center={center}
            marker={marker}
            privacyRadiusMeters={pin || existingPin ? null : viewport?.privacyRadiusMeters ?? null}
            onPress={(coordinate) => {
              setPin(coordinate);
              setBrowseCenter(coordinate);
            }}
            attribution={config.data?.tileAttribution}
            accessibilityLabel="Map to place the property pin"
            className="h-64 w-full"
          />

          {!!catalog.data && (
            <HomesAreaPicker
              areas={catalog.data.areas}
              selectedLabel={areaLabel ?? projection.areaLabel}
              onSelect={(area) => {
                setAreaLabel(area.label);
                setBrowseCenter(area.approximateCenter);
              }}
            />
          )}

          <TextField label="Public area label" value={areaLabel ?? projection.areaLabel ?? ""} onChangeText={setAreaLabel} />

          <Button title={saving ? "Saving" : "Save property location"} loading={saving} onPress={() => void save()} />
          <Text variant="footnote" tone="subtle">
            The exact pin stays private. It is only used to measure distance and to look up nearby places.
          </Text>
        </>
      )}
    </ScrollView>
  );
}
