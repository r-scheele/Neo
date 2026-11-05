import { useRouter } from "expo-router";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { IconButton, Text } from "@/components/ui";

/** The header of the inspection screens: a back button and the screen name. */
export function FeatureHeader({ title, subtitle }: { title: string; subtitle?: string }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const back = () => (router.canGoBack() ? router.back() : router.replace("/home"));

  return (
    <View className="bg-surface px-4 pb-2" style={{ paddingTop: insets.top }}>
      <View className="flex-row items-center gap-3">
        <IconButton icon="chevronLeft" accessibilityLabel="Back" onPress={back} />
        <View className="flex-1">
          <Text variant="title" accessibilityRole="header">
            {title}
          </Text>
          {subtitle ? (
            <Text variant="caption" tone="muted">
              {subtitle}
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}
