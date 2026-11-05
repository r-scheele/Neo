import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { View } from "react-native";

import { readMutualConsentCard, useListerConsent } from "@/features/homes/connections";
import { ListerReviewView } from "@/features/homes/privacy-flow/lister-review";

/**
 * A lister reviews one request about their listing.
 *
 * The consent wording and the masked seeker come from the backend card, so
 * nothing private is shown before both people agree.
 */
export default function ListerRequestScreen() {
  const { interestId } = useLocalSearchParams<{ interestId: string }>();
  const router = useRouter();
  const interest = useListerConsent(interestId);
  const details = readMutualConsentCard(interest.card);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/connections" as never);
  };
  const backToRequests = () => router.replace("/homes/connections" as never);

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ListerReviewView
        consent={interest.consent}
        listing={details?.listing}
        loading={interest.loading}
        error={interest.error}
        busy={interest.busy}
        actionError={interest.actionError}
        expired={interest.expired}
        onRetry={interest.retry}
        onDismissError={interest.clearActionError}
        onApprove={() => void interest.approve()}
        onDecline={() => void interest.decline()}
        onBack={back}
        onBackToRequests={backToRequests}
      />
    </View>
  );
}
