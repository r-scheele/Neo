import { StatusBar } from "expo-status-bar";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { EmptyBlock } from "@/components/homes/handoff";
import { Skeleton } from "@/components/ui";
import { LoadError } from "@/components/load-error";
import {
  readInterestConfirmCard,
  useInterestReview,
} from "@/features/homes/connections";
import { useHomesApartmentDetail, useHomesMapsConfig } from "@/features/homes/maps-details";
import { ApartmentBody } from "@/features/homes/search-flow/apartment-body";
import { InterestConfirmSheet, InterestStatusScreen } from "@/features/homes/search-flow/interest-screen";

/**
 * Interest: confirm once, then follow the request.
 *
 * The handoff puts the confirmation in a sheet over the apartment page. After
 * it is sent, the same route shows the request status timeline, and contact
 * details still appear only after both people agree.
 */
export default function InterestReviewScreen() {
  const { matchId } = useLocalSearchParams<{ matchId: string }>();
  const router = useRouter();
  const interest = useInterestReview(matchId);
  const detail = useHomesApartmentDetail(matchId);
  const config = useHomesMapsConfig();
  const [justSent, setJustSent] = useState(false);

  const details = readInterestConfirmCard(interest.card);
  const review = interest.review;
  const sheetMode = !!review && (review.status === "awaiting_confirmation" || interest.expired);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/connections" as never);
  };

  const backToRequests = () => router.replace("/homes/connections" as never);

  const send = async () => {
    await interest.send();
    setJustSent(true);
  };

  const withdraw = async () => {
    await interest.withdraw();
    setJustSent(false);
  };

  if (interest.loading && !review) {
    return (
      <View className="flex-1 gap-4 bg-surface px-5 pt-16">
        <StatusBar style="dark" />
        <Skeleton className="h-8 w-3/5 rounded-sm" />
        <Skeleton className="h-64 w-full rounded-lg" />
        <Skeleton className="h-14 w-full rounded-full" />
      </View>
    );
  }

  if (interest.error && !review) {
    return (
      <View className="flex-1 justify-center bg-surface">
        <StatusBar style="dark" />
        <LoadError error={interest.error} subject="this request" onRetry={interest.retry} />
      </View>
    );
  }

  if (!review) {
    return (
      <View className="flex-1 justify-center bg-surface px-5">
        <StatusBar style="dark" />
        <EmptyBlock
          icon="searchOff"
          title="This apartment is not available"
          message="It may have changed since you last looked. Open your current matches again."
          action={{ title: "Back to your requests", onPress: backToRequests }}
        />
      </View>
    );
  }

  if (!sheetMode) {
    return (
      <View className="flex-1 bg-surface">
        <StatusBar style="dark" />
        <InterestStatusScreen
          status={review.status}
          justSent={justSent}
          listing={details?.listing ?? null}
          busy={interest.busy}
          error={interest.actionError?.message}
          onDismissError={interest.clearActionError}
          onWithdraw={() => void withdraw()}
          onBackToRequests={backToRequests}
          onOpenContact={backToRequests}
          onBack={back}
        />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView className="flex-1" contentContainerClassName="pb-10" pointerEvents="none">
        {detail.data ? (
          <ApartmentBody
            detail={detail.data}
            routes={detail.routes}
            places={detail.places}
            mode="driving"
            tileAttribution={config.data?.tileAttribution}
          />
        ) : (
          <View className="gap-3">
            <Skeleton className="w-full" style={{ aspectRatio: 16 / 10 }} />
            <View className="gap-3 px-5">
              <Skeleton className="h-7 w-4/5 rounded-sm" />
              <Skeleton className="h-6 w-2/5 rounded-sm" />
            </View>
          </View>
        )}
      </ScrollView>

      <InterestConfirmSheet
        listing={details?.listing ?? null}
        expiresAt={review.reviewExpiresAt}
        busy={interest.busy}
        expired={interest.expired}
        error={interest.actionError && !interest.expired ? interest.actionError.message : undefined}
        onDismissError={interest.clearActionError}
        onSend={() => void send()}
        onReviewAgain={interest.retry}
        onNotNow={back}
      />
    </View>
  );
}
