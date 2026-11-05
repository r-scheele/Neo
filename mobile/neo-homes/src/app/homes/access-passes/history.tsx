import { StatusBar } from "expo-status-bar";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useRef } from "react";
import { View } from "react-native";

import { useAccessPassHistory } from "@/features/homes/access-passes/use-access-passes";
import { PassHistoryView } from "@/features/homes/privacy-flow/passes";

/** Every pass this account bought, with its status and what happened to it. */
export default function AccessPassHistoryScreen() {
  const router = useRouter();
  const { history, error, retry, refresh, refreshing, refreshError, clearRefreshError } = useAccessPassHistory();

  // A purchase made on the checkout screen has to show up here.
  const firstFocus = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (firstFocus.current) {
        firstFocus.current = false;
        return;
      }
      void refresh();
    }, [refresh]),
  );

  const back = () => (router.canGoBack() ? router.back() : router.replace("/homes/access-passes" as never));

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <PassHistoryView
        checkouts={history}
        loading={!history && !error}
        error={error}
        refreshError={refreshError}
        onRetry={retry}
        onDismissRefreshError={clearRefreshError}
        refreshing={refreshing}
        onRefresh={() => void refresh()}
        onOpen={(checkoutId) =>
          router.push({ pathname: "/homes/access-passes/checkout/[checkoutId]", params: { checkoutId } })
        }
        onSeePasses={() => router.replace("/homes/access-passes" as never)}
        onBack={back}
      />
    </View>
  );
}
