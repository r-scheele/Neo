import { useRouter, type Href } from "expo-router";
import { View } from "react-native";

import { IconButton, Text } from "@/components/ui";

/** The header of a Homes connection screen: a back button and a title. */
export function ScreenHeader({ title, subtitle, backTo }: { title: string; subtitle?: string; backTo?: Href }) {
  const router = useRouter();
  const back = () => {
    if (backTo) {
      router.replace(backTo);
      return;
    }
    if (router.canGoBack()) router.back();
    else router.replace("/home");
  };
  return (
    <View className="flex-row items-center gap-3 px-4 pb-3 pt-2">
      <IconButton icon="chevronLeft" accessibilityLabel="Go back" variant="outline" size="nav" onPress={back} />
      <View className="flex-1">
        <Text variant="title" accessibilityRole="header" numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="caption" tone="muted" numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
