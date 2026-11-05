import { Image } from "expo-image";
import { useState } from "react";
import { Linking, Pressable, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from "react-native";

import { Text } from "@/components/ui/text";
import { cn } from "@/lib/cn";

import { homesTileUrl } from "../api";
import {
  homesCoordinateAtViewportPoint,
  homesMetersToPoints,
  homesViewportPointFor,
  homesVisibleTiles,
  TILE_SIZE,
  type HomesMapCoordinate,
} from "../tile-math";

export type HomesMapViewProps = {
  center: HomesMapCoordinate;
  zoom?: number;
  marker?: HomesMapCoordinate | null;
  /** Drawn as a soft circle, so a withheld address still reads as an area. */
  privacyRadiusMeters?: number | null;
  onPress?: (coordinate: HomesMapCoordinate) => void;
  attribution?: string;
  /** Hide the zoom/pan controls when the map is a thumbnail or a picker canvas. */
  controls?: boolean;
  /** Hide the attribution link on thumbnails. */
  showAttribution?: boolean;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  className?: string;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
};

/**
 * The map.
 *
 * Tiles come from the Homes backend, which proxies them so no tile provider
 * key reaches the app. The marker never shows an exact address: when the
 * backend withholds one, the marker sits on the area's approximate centre and
 * the soft circle shows how wide that area is.
 */
export function HomesMapView({
  center,
  zoom: initialZoom = 12,
  marker,
  privacyRadiusMeters,
  onPress,
  attribution = "© OpenStreetMap contributors",
  controls = true,
  showAttribution = true,
  loading,
  error,
  onRetry,
  className,
  style,
  accessibilityLabel = "Map",
}: HomesMapViewProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState(initialZoom);
  const [pan, setPan] = useState({ x: 0, y: 0, center });
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  if (pan.center.latitude !== center.latitude || pan.center.longitude !== center.longitude) {
    setPan({ x: 0, y: 0, center });
  }
  const viewCenter = homesCoordinateAtViewportPoint(center, zoom, size.width, size.height, size.width / 2 + pan.x, size.height / 2 + pan.y);

  const onLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setSize({ width, height });
  };

  const tiles = size.width > 0 && size.height > 0 ? homesVisibleTiles(viewCenter, zoom, size.width, size.height) : [];
  const markerPoint = marker && size.width > 0 ? homesViewportPointFor(viewCenter, zoom, size.width, size.height, marker) : null;

  const radiusPoints = privacyRadiusMeters
    ? homesMetersToPoints(privacyRadiusMeters, zoom, center.latitude)
    : 0;

  return (
    <View className={cn("overflow-hidden rounded-3xl bg-surface-muted", className)} style={style} onLayout={onLayout}>
      <Pressable
        accessibilityRole="image"
        accessibilityLabel={accessibilityLabel}
        className="absolute inset-0"
        onPress={(event) => {
          if (!onPress || size.width === 0) return;
          const { locationX, locationY } = event.nativeEvent;
          if (failed) return;
          onPress(homesCoordinateAtViewportPoint(viewCenter, zoom, size.width, size.height, locationX, locationY));
          setPan({ x: 0, y: 0, center });
        }}
      >
        {tiles.map((tile) => (
          <Image
            key={`${zoom}:${tile.x}:${tile.y}:${attempt}`}
            source={{ uri: homesTileUrl(zoom, tile.x, tile.y) }}
            onError={() => setFailed(true)}
            style={{
              position: "absolute",
              left: tile.left,
              top: tile.top,
              width: TILE_SIZE,
              height: TILE_SIZE,
            }}
            contentFit="cover"
            cachePolicy="memory-disk"
            transition={0}
          />
        ))}
        {radiusPoints > 0 && (
          <View
            pointerEvents="none"
            className="border border-accent bg-accent opacity-20"
            style={{
              position: "absolute",
              left: (markerPoint?.x ?? size.width / 2) - radiusPoints,
              top: (markerPoint?.y ?? size.height / 2) - radiusPoints,
              width: radiusPoints * 2,
              height: radiusPoints * 2,
              borderRadius: radiusPoints,
            }}
          />
        )}
        {markerPoint && (
          <View
            pointerEvents="none"
            style={{ position: "absolute", left: markerPoint.x - 10, top: markerPoint.y - 34, width: 20, height: 34 }}
          >
            <View className="h-6 w-6 rounded-full border-2 border-surface bg-accent" />
            <View className="-mt-2 h-3 w-3 rotate-45 border-b-2 border-r-2 border-surface bg-accent" style={{ alignSelf: "center" }} />
          </View>
        )}
        {loading && (
          <View className="absolute inset-0 items-center justify-center bg-surface-muted">
            <Text variant="label" tone="muted">Loading the map…</Text>
          </View>
        )}
        {(!!error || failed) && (
          <View className="absolute inset-0 items-center justify-center gap-2 bg-surface-muted px-6">
            <Text variant="label" tone="danger" className="text-center">{error ?? "The map could not load."}</Text>
              <Pressable accessibilityRole="button" onPress={() => { setFailed(false); setAttempt((value) => value + 1); onRetry?.(); }} className="rounded-full bg-ink px-4 py-2">
                <Text variant="label" tone="inverse">Try again</Text>
              </Pressable>
          </View>
        )}
      </Pressable>
      {!failed && !error && controls && (
        <View className="absolute top-2 left-2 flex-row gap-1">
          {[
            { label: "Zoom in", text: "+", action: () => setZoom((value) => Math.min(16, value + 1)) },
            { label: "Zoom out", text: "−", action: () => setZoom((value) => Math.max(2, value - 1)) },
            { label: "Move map west", text: "←", action: () => setPan((value) => ({ ...value, x: value.x - size.width / 2 })) },
            { label: "Move map east", text: "→", action: () => setPan((value) => ({ ...value, x: value.x + size.width / 2 })) },
            { label: "Move map north", text: "↑", action: () => setPan((value) => ({ ...value, y: value.y - size.height / 2 })) },
            { label: "Move map south", text: "↓", action: () => setPan((value) => ({ ...value, y: value.y + size.height / 2 })) },
          ].map((control) => (
            <Pressable key={control.label} accessibilityRole="button" accessibilityLabel={control.label} onPress={control.action} className="h-10 w-10 items-center justify-center rounded-full bg-surface">
              <Text variant="label">{control.text}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {!!attribution && showAttribution && (
        <Pressable accessibilityRole="link" accessibilityLabel="OpenStreetMap copyright and attribution" onPress={() => void Linking.openURL("https://www.openstreetmap.org/copyright")} className="absolute bottom-2 right-2 rounded-full bg-surface px-2 py-1">
          <Text variant="footnote" tone="muted">{attribution}</Text>
        </Pressable>
      )}
    </View>
  );
}
