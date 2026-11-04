import { StatusBar } from "expo-status-bar";
import { useState } from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import { View } from "react-native";

import {
  HomesPlaceSearch,
  homesSaveDistanceFilter,
  homesSaveSearchLocation,
  useHomesAreaCatalog,
  useHomesMapsConfig,
  useHomesSearchLocation,
} from "@/features/homes/maps-details";
import type { HomesMapCoordinate } from "@/features/homes/maps-details";
import { LocationPickerScreen } from "@/features/homes/search-flow/location-screen";
import type { HomesAreaCatalogEntry } from "@/features/homes/maps-details/types";

function messageOf(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "Neo could not save that just now. Please try again.";
}

/**
 * The private reference pin.
 *
 * The map is the picker: tap to drop the pin, choose how wide the area around
 * it should be, or pick a public area instead. Only the guest ever sees the
 * pin itself; everyone else sees the area.
 */
export default function HomesSearchLocationScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ subscriptionId?: string }>();
  const subscriptionId = typeof params.subscriptionId === "string" ? params.subscriptionId : undefined;

  const config = useHomesMapsConfig();
  const catalog = useHomesAreaCatalog();
  const location = useHomesSearchLocation(subscriptionId);

  const projection = location.data;
  const [browseCenter, setBrowseCenter] = useState<HomesMapCoordinate | null>(null);
  const [pin, setPin] = useState<HomesMapCoordinate | null>(null);
  const [selectedRadius, setSelectedRadius] = useState<number | null>(null);
  const [choosingArea, setChoosingArea] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const existingPin = projection?.ownerDraftPinPreview ?? null;
  const viewportCenter = projection?.safeViewport.approximateCenter ?? { latitude: 9.0765, longitude: 7.3986 };
  const center = browseCenter ?? pin ?? existingPin ?? viewportCenter;
  const radius = selectedRadius ?? projection?.maxDistanceKm ?? 3;

  const saveLocation = async (input: { referencePin?: HomesMapCoordinate; areaLabel?: string }) => {
    if (!subscriptionId || !projection) {
      setFailure("A search is needed before its location can be saved.");
      return;
    }
    setSaving(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      let version = projection.version;
      const result = await homesSaveSearchLocation({
        subscriptionId,
        expectedVersion: version,
        ...(input.areaLabel ? { areaLabel: input.areaLabel } : {}),
        ...(input.referencePin
          ? {
              referencePin: {
                latitude: input.referencePin.latitude,
                longitude: input.referencePin.longitude,
                source: "whatsapp_pinned_location" as const,
              },
            }
          : {}),
      });
      version = result.location.version;
      await homesSaveDistanceFilter({ subscriptionId, expectedVersion: version, maxDistanceKm: radius });
      router.back();
    } catch (error) {
      setFailure(messageOf(error));
    } finally {
      setSaving(false);
    }
  };

  const useLocation = () => {
    const chosen = pin ?? (browseCenter ? null : existingPin);
    if (!chosen) {
      setNotice("Tap the map to drop your private pin first.");
      return;
    }
    void saveLocation({ referencePin: chosen });
  };

  const selectArea = (area: HomesAreaCatalogEntry) => {
    void saveLocation({ areaLabel: area.label });
  };

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/maps-details" as never);
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <LocationPickerScreen
        center={center}
        pin={pin ?? (browseCenter ? null : existingPin)}
        privacyRadiusMeters={pin ? null : projection?.safeViewport.privacyRadiusMeters ?? null}
        viewportCenter={viewportCenter}
        tileAttribution={config.data?.tileAttribution}
        selectedRadius={radius}
        saving={saving}
        error={failure ?? catalog.error?.message}
        notice={notice}
        choosingArea={choosingArea}
        publicAreaSearch={<HomesPlaceSearch initialQuery={projection?.areaLabel ?? ""} onSelect={(coordinate) => {
          setBrowseCenter(coordinate);
          setPin(null);
          setChoosingArea(false);
          setNotice("Public area found. Tap the map to choose your private reference pin.");
        }} />}
        areas={(catalog.data?.areas ?? []).map((area) => ({ id: area.id, label: area.label }))}
        selectedAreaLabel={projection?.areaLabel ?? null}
        onPressMap={(coordinate) => {
          setPin(coordinate);
          setBrowseCenter(coordinate);
          setNotice(undefined);
        }}
        onSelectRadius={(value) => setSelectedRadius(value)}
        onUseLocation={useLocation}
        onStartChooseArea={() => setChoosingArea(true)}
        onUseMap={() => setChoosingArea(false)}
        onSelectArea={(area) => {
          const match = catalog.data?.areas.find((entry) => entry.id === area.id);
          if (match) selectArea(match);
        }}
        onDismissError={() => {
          setFailure(undefined);
          if (catalog.error) void catalog.refresh();
        }}
        onDismissNotice={() => setNotice(undefined)}
        onBack={back}
      />
    </View>
  );
}
