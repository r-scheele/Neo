import { StatusBar } from "expo-status-bar";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Linking, View } from "react-native";

import {
  useAccessPassCheckout,
  useAccessPassOverview,
} from "@/features/homes/access-passes/use-access-passes";
import { CheckoutView } from "@/features/homes/privacy-flow/passes";

/**
 * One urgency-pass checkout.
 *
 * Every status is read from the backend; this screen cannot grant a pass on
 * its own. The active state also carries the handoff's expiring and expired
 * pass views, because the app has no separate active-pass route.
 */
export default function AccessPassCheckoutScreen() {
  const { checkoutId } = useLocalSearchParams<{ checkoutId: string }>();
  const router = useRouter();
  const [paymentOpenError, setPaymentOpenError] = useState<string | null>(null);
  const { checkout, error, retry, refresh, refreshing, activate, working, actionError, clearActionError } =
    useAccessPassCheckout(checkoutId ?? "");
  const overview = useAccessPassOverview();

  const back = () => (router.canGoBack() ? router.back() : router.replace("/homes/access-passes" as never));

  const openPayment = () => {
    if (!checkout?.providerCheckoutUrl) {
      setPaymentOpenError("Checkout isn't open yet. No payment was taken and no pass is active.");
      return;
    }
    setPaymentOpenError(null);
    Linking.openURL(checkout.providerCheckoutUrl).catch(() =>
      setPaymentOpenError("Couldn’t open the payment page. Try again or check the status when you return."),
    );
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <CheckoutView
        checkout={checkout}
        loading={!checkout && !error}
        error={error}
        actionError={actionError}
        onDismissActionError={clearActionError}
        onRetry={retry}
        refreshing={refreshing}
        onRefresh={() => void refresh()}
        working={working}
        onActivate={() => void activate()}
        paymentOpenError={paymentOpenError}
        onOpenPayment={openPayment}
        onDismissPaymentError={() => setPaymentOpenError(null)}
        onBack={back}
        capacity={overview.overview?.capacity}
      />
    </View>
  );
}
