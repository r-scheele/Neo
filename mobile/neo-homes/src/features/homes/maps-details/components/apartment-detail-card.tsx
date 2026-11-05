import { useState } from "react";
import { Image } from "expo-image";
import { Linking, Pressable, ScrollView, View } from "react-native";

import { Alert, Button } from "@/components/ui";
import { homesPrepareMedia } from "../api";
import { Text } from "@/components/ui/text";

import { HomesAmenitiesCard } from "./amenities-card";
import { HomesDistanceCard } from "./distance-card";
import { HomesMapView } from "./map-view";
import { homesFormatNaira } from "../format";
import type { HomesApartmentDetailProjection, HomesApprovedMediaProjection, HomesTravelMode } from "../types";

/**
 * The apartment detail.
 *
 * It shows what the lister supplied: the type, the area, the rent and its
 * fees, the availability and the media they have approved. The location is
 * the public area, never the address.
 */
export function HomesApartmentDetailCard({
  detail,
  activeTravelMode,
  onChangeTravelMode,
  tileAttribution,
  className,
}: {
  detail: HomesApartmentDetailProjection;
  activeTravelMode?: HomesTravelMode;
  onChangeTravelMode?: (mode: HomesTravelMode) => void;
  tileAttribution?: string;
  className?: string;
}) {
  const viewport = detail.publicLocationViewport;
  const [loaded, setLoaded] = useState<Record<string, HomesApprovedMediaProjection[]>>({});
  const [preparing, setPreparing] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const loadMedia = async (mediaId: string) => {
    setPreparing(mediaId); setMediaError(null);
    try { const result = await homesPrepareMedia(detail.matchId, mediaId); setLoaded((previous) => ({ ...previous, [mediaId]: result.media })); }
    catch { setMediaError("This media could not load. Refresh the apartment and try again."); }
    finally { setPreparing(null); }
  };
  const mediaItems = detail.approvedMedia.flatMap((media) => loaded[media.id] ?? [media]);
  return (
    <View className={`gap-4 ${className ?? ""}`}>
      {detail.approvedMedia.length > 0 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} className="gap-3">
          {mediaItems.map((media) => (
            <View key={media.id} className="h-44 w-64 overflow-hidden rounded-2xl bg-surface-muted">
              {media.signedUrl && media.mediaType === "video" ? (
                <Pressable accessibilityRole="button" accessibilityLabel="Play approved video" className="flex-1 items-center justify-center" onPress={() => void Linking.openURL(media.signedUrl!)}>
                  <Text variant="label">Play approved video {media.chapterLabel ?? ""}</Text>
                </Pressable>
              ) : media.signedUrl ? (
                <Image
                  accessibilityLabel={media.roomLabel ?? "Approved apartment photo"}
                  source={{ uri: media.signedUrl }}
                  style={{ width: "100%", height: "100%" }}
                  contentFit="cover"
                  transition={120}
                  cachePolicy="none"
                />
              ) : (
                <View className="flex-1 items-center justify-center">
                  <Button title={`Load approved ${media.mediaType}`} size="sm" disabled={preparing !== null} loading={preparing === media.id} onPress={() => void loadMedia(media.id)} />
                </View>
              )}
            </View>
          ))}
        </ScrollView>
      )}

      {mediaError && <Alert tone="danger" message={mediaError} />}
      <View className="gap-2 rounded-3xl border border-border bg-surface p-4">
        <Text variant="stayTitle" accessibilityRole="header">{detail.apartmentType} in {detail.areaLabel}</Text>
        <Text variant="body" tone="muted">{detail.propertyNarrative}</Text>
        <Text variant="title">{detail.costs.complete ? `Total package: ${homesFormatNaira(detail.costs.knownUpfrontMinorUnits)}` : `Total package not confirmed. Known charges: ${homesFormatNaira(detail.costs.knownUpfrontMinorUnits)}`}</Text>
        <Text variant="footnote" tone="muted">
          {detail.availableFrom ? `Available from ${detail.availableFrom}` : "Availability is not confirmed"}
        </Text>
        <View className="gap-1 border-t border-border pt-3">
          {detail.costs.lines.map((line) => (
            <Text key={line} variant="footnote" tone="muted">{line}</Text>
          ))}
        </View>
        {!detail.costs.complete && <Text variant="footnote" tone="danger">Some costs are not confirmed. {detail.costs.unknowns.join(" ")}</Text>}
        {!detail.current && <Text variant="footnote" tone="danger">This match is no longer current. Availability must be checked again.</Text>}
        {detail.approvedMedia.length === 0 && (
          <Text variant="footnote" tone="muted">
            The supplier has not approved any photos or videos for matched renters yet.
          </Text>
        )}
      </View>

      <View className="gap-2">
        <HomesMapView
          center={viewport.approximateCenter}
          marker={viewport.approximateCenter}
          privacyRadiusMeters={viewport.privacyRadiusMeters}
          attribution={tileAttribution}
          accessibilityLabel={`Map of ${viewport.areaLabel}`}
          className="h-52 w-full"
        />
        <View className="flex-row items-center gap-2">
          
          <Text variant="footnote" tone="subtle">{viewport.privacyNotice}</Text>
        </View>
      </View>

      <HomesDistanceCard
        comparison={detail.distanceComparison}
        activeTravelMode={activeTravelMode}
        onChangeTravelMode={onChangeTravelMode}
      />

      <HomesAmenitiesCard amenities={detail.nearbyAmenities} />

      <View className="flex-row items-start gap-2 rounded-3xl bg-surface-muted p-4">
        
        <Text variant="footnote" tone="muted">{detail.privacyBoundary.notice}</Text>
      </View>
    </View>
  );
}
