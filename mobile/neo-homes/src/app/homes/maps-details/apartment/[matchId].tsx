import { StatusBar } from "expo-status-bar";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EmptyBlock } from "@/components/homes/handoff";
import { Button, Icon, Skeleton, Text } from "@/components/ui";
import { needsSignIn } from "@/features/homes/connections";
import {
  homesRefreshTravelEvidence,
  useHomesApartmentDetail,
  useHomesMapsConfig,
} from "@/features/homes/maps-details";
import type { HomesTravelMode } from "@/features/homes/maps-details/types";
import { ApartmentBody } from "@/features/homes/search-flow/apartment-body";
import { BottomBar, Card, NavBack, Notice } from "@/features/homes/search-flow/ui";
import { HomesMatchWorkplaceDistance } from "@/features/homes/distance-reward/workplace-distance";
import { HomesMoverThankYouEntry } from "@/features/homes/distance-reward/thank-you-entry";

function messageOf(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "Neo could not finish that just now. Please try again.";
}

/**
 * The apartment, from a match.
 *
 * It combines the handoff's match detail and apartment screens: the approved
 * media, why the apartment matches, the supplier-reported costs, the public
 * area, the distance evidence and the photos. Exact addresses and contacts
 * stay private until both people agree.
 */
export default function HomesApartmentDetailScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ matchId?: string }>();
  const matchId = typeof params.matchId === "string" ? params.matchId : undefined;

  const config = useHomesMapsConfig();
  const detail = useHomesApartmentDetail(matchId);
  const [travelMode, setTravelMode] = useState<HomesTravelMode>("driving");
  const [refreshingTravel, setRefreshingTravel] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [saved, setSaved] = useState<boolean | undefined>(undefined);

  const signedOut = [detail.error, detail.routes.error, detail.places.error].some(needsSignIn);
  const projection = signedOut ? undefined : detail.data;
  const isSaved = saved ?? projection?.saved ?? false;
  const isInterested = projection?.matchStatus === "interested" || projection?.matchStatus === "introduced";
  const stale = !!projection && (!projection.current || projection.matchStatus === "stale" || projection.matchStatus === "expired" || projection.matchStatus === "declined");

  const refreshTravel = async () => {
    if (!matchId) return;
    setRefreshingTravel(true);
    setFailure(undefined);
    setNotice(undefined);
    try {
      const { evidenceId } = await homesRefreshTravelEvidence(matchId);
      const loaded = await detail.refresh();
      if (!evidenceId) setFailure("Neo could not record fresh travel evidence just now. Please try again.");
      else if (loaded) setNotice("Fresh travel evidence was recorded for this home and search.");
    } catch (error) {
      if (error instanceof Error && needsSignIn(error)) await detail.refresh();
      else setFailure(messageOf(error));
    } finally {
      setRefreshingTravel(false);
    }
  };

;

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/search-agent/matches" as never);
  };

  const openInterest = () => {
    if (!matchId) return;
    router.push({ pathname: "/homes/connections/interest/[matchId]", params: { matchId } } as never);
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />

      <ScrollView
        className="flex-1"
        contentContainerClassName="pb-10"
        refreshControl={<RefreshControl refreshing={detail.loading && !!projection} onRefresh={() => void detail.refresh()} />}
      >
        {!signedOut && (failure || (detail.error && projection)) ? (
          <View className="px-5 pt-2">
            <Notice
              tone="danger"
              message={failure ?? detail.error?.message ?? "Neo is not reachable right now. Please try again."}
              action={{ label: "Try again", onPress: () => void detail.refresh() }}
              onDismiss={() => setFailure(undefined)}
            />
          </View>
        ) : null}
        {notice && !signedOut ? <View className="px-5 pt-2"><Notice tone="success" message={notice} onDismiss={() => setNotice(undefined)} /></View> : null}
        {projection && stale ? (
          <View className="px-5 pt-2">
            <Notice tone="neutral" message="This apartment is not available." />
          </View>
        ) : null}

        {projection ? (
          <>
          <ApartmentBody
            detail={projection}
            routes={detail.routes}
            places={detail.places}
            mode={travelMode}
            onChangeMode={setTravelMode}
            tileAttribution={config.data?.tileAttribution}
            onRefreshTravel={() => void refreshTravel()}
            refreshingTravel={refreshingTravel}
          />
          <View className="gap-4 px-5 pt-4 pb-14">
            <HomesMatchWorkplaceDistance matchId={projection.matchId} />
            <HomesMoverThankYouEntry matchId={projection.matchId} />
          </View>
          </>
        ) : signedOut ? (
          <EmptyBlock
            className="mt-32"
            icon="lock"
            title="Sign in to use Homes"
            message="Homes uses the WhatsApp number you signed in with. Sign in to see this apartment."
            action={{ title: "Go to the home screen", onPress: () => router.replace("/home") }}
          />
        ) : detail.error ? (
          <View className="gap-4 px-5 pt-16">
            <View className="gap-2">
              <Text tone="muted">Neo could not open this apartment. Check your connection and try again.</Text>
            </View>
            <Card>
              <Text variant="label">What you can do</Text>
              <Text variant="caption" tone="muted" className="mt-2">
                {detail.error.message}
              </Text>
              <Button title="Try again" variant="secondary" className="mt-4" onPress={() => void detail.refresh()} />
            </Card>
          </View>
        ) : (
          <View className="gap-4">
            <Skeleton className="w-full" style={{ aspectRatio: 16 / 10 }} />
            <View className="gap-3 px-5">
              <Skeleton className="h-7 w-4/5 rounded-sm" />
              <Skeleton className="h-6 w-2/5 rounded-sm" />
              <Skeleton className="h-4 w-1/2 rounded-sm" />
            </View>
            <View className="px-5">
              <Skeleton className="h-40 w-full rounded-lg" />
            </View>
            <View className="px-5">
              <Skeleton className="h-52 w-full rounded-lg" />
            </View>
          </View>
        )}
      </ScrollView>

      <View className="absolute left-5" style={{ top: insets.top + 8 }} pointerEvents="box-none">
        <NavBack onPress={back} overlay topInset={false} accessibilityLabel="Back" />
      </View>

      {projection ? (
        <BottomBar>
          <View className="flex-row gap-3">
            <View className="flex-1">
              <Button
                title={isSaved ? "Saved" : "Save"}
                variant="secondary"
                icon={<Icon name="bookmark" size={20} tone="ink" />}
                onPress={() => setSaved(!isSaved)}
              />
            </View>
            <View style={{ flex: 1.4 }}>
              <Button
                title="I’m interested"
                disabled={isInterested || stale}
                onPress={openInterest}
              />
            </View>
          </View>
        </BottomBar>
      ) : null}
    </View>
  );
}
