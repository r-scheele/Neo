import { StatusBar } from "expo-status-bar";
import { useState } from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import { View } from "react-native";

import {
  homesSaveDistanceFilter,
  useHomesMapsConfig,
  useHomesSearchLocation,
} from "@/features/homes/maps-details";
import type { HomesTravelMode } from "@/features/homes/maps-details";
import { LocationDistanceScreen } from "@/features/homes/search-flow/location-screen";

function messageOf(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "Neo could not finish that just now. Please try again.";
}

/**
 * Location and distance: the public area or the guest's private reference,
 * the straight-line radius, the travel mode and the provider note.
 */
export default function HomesMapsDetailsScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ subscriptionId?: string }>();
  const subscriptionId = typeof params.subscriptionId === "string" ? params.subscriptionId : undefined;

  const config = useHomesMapsConfig();
  const location = useHomesSearchLocation(subscriptionId);

  const projection = location.data;
  const [draft, setDraft] = useState<{
    version?: number;
    distance?: number;
    mode?: HomesTravelMode;
    minutes?: string;
  }>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [failure, setFailure] = useState<string>();

  // Edits belong to one saved version; after a save the new projection is the
  // source of truth again without an effect that writes state during render.
  const edits = draft && draft.version === projection?.version ? draft : undefined;
  const providerUnavailable = !config.data?.routingProvider || !!config.error;
  const selectedDistance = edits?.distance ?? projection?.maxDistanceKm ?? undefined;
  const selectedMode = edits?.mode ?? projection?.travelMode ?? "driving";
  const minutes = edits?.minutes ?? (projection?.desiredTravelMinutes ? String(projection.desiredTravelMinutes) : "");

  const edit = (patch: { distance?: number; mode?: HomesTravelMode; minutes?: string }) => {
    setDraft({
      version: projection?.version,
      distance: selectedDistance,
      mode: selectedMode,
      minutes,
      ...patch,
    });
    setSaved(false);
  };

  const save = async () => {
    if (!subscriptionId || !projection) return;
    const parsedMinutes = minutes.trim() ? Number(minutes.trim()) : undefined;
    if (parsedMinutes !== undefined && (!Number.isInteger(parsedMinutes) || parsedMinutes <= 0 || parsedMinutes > 600)) {
      setFailure("Enter a travel time in whole minutes between 1 and 600.");
      return;
    }
    setSaving(true);
    setSaved(false);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const result = await homesSaveDistanceFilter({
        subscriptionId,
        expectedVersion: projection.version,
        ...(selectedDistance !== undefined ? { maxDistanceKm: selectedDistance } : {}),
        ...(parsedMinutes !== undefined
          ? { desiredTravelMinutes: parsedMinutes, travelMode: selectedMode, mobilityPreferenceConfirmed: true }
          : {}),
      });
      await location.refresh();
      if (result.searchPaused) {
        setNotice("Saved. Your search was paused so you can review it before it runs again.");
      } else {
        setSaved(true);
      }
    } catch (error) {
      setFailure(messageOf(error));
    } finally {
      setSaving(false);
    }
  };

  const clear = () => {
    setDraft(undefined);
    setSaved(false);
    setFailure(undefined);
    setNotice("Cleared unsaved changes.");
  };

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/search-agent/searches" as never);
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <LocationDistanceScreen
        areaLabel={projection?.areaLabel ?? null}
        hasPin={!!projection?.hasPrivateReferencePin}
        pin={projection?.ownerDraftPinPreview ?? null}
        viewportCenter={projection?.safeViewport.approximateCenter ?? { latitude: 9.0765, longitude: 7.3986 }}
        privacyRadiusMeters={projection?.safeViewport.privacyRadiusMeters ?? null}
        maxDistanceKm={projection?.maxDistanceKm ?? null}
        providerName={config.data?.routingProvider ?? null}
        providerUnavailable={providerUnavailable}
        updatedAt={projection?.updatedAt ?? null}
        supportedModes={config.data?.supportedTravelModes}
        tileAttribution={config.data?.tileAttribution}
        loading={location.loading || !projection}
        error={failure ?? location.error?.message ?? config.error?.message}
        notice={notice}
        saved={saved}
        saving={saving}
        selectedDistanceKm={selectedDistance}
        selectedMode={selectedMode}
        minutes={minutes}
        onSelectDistance={(value) => edit({ distance: value })}
        onSelectMode={(mode) => edit({ mode })}
        onChangeMinutes={(value) => edit({ minutes: value.replace(/[^0-9]/g, "") })}
        onDismissSaved={() => setSaved(false)}
        onDismissError={() => {
          setFailure(undefined);
          if (location.error) void location.refresh();
        }}
        onDismissNotice={() => setNotice(undefined)}
        onClear={clear}
        onSave={() => void save()}
        onOpenPicker={() =>
          router.push({ pathname: "/homes/maps-details/search-location", params: { subscriptionId } } as never)
        }
        onBack={back}
        onRetry={() => void location.refresh()}
        refreshing={location.loading && !!projection}
        onRefresh={() => void location.refresh()}
        canSave={!!projection}
      />
    </View>
  );
}
