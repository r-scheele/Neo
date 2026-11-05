import { useRouter } from "expo-router";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Icon, Text } from "@/components/ui";

/**
 * The header every pass screen uses. It is pushed over the tabs, so it needs
 * its own back affordance and a clear title.
 */
export function PassHeader({
  title,
  subtitle,
  onBack,
  trailing,
}: {
  title: string;
  subtitle?: string;
  onBack?: () => void;
  trailing?: React.ReactNode;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const back = onBack ?? (() => (router.canGoBack() ? router.back() : router.replace("/home")));

  return (
    <View style={{ marginTop: insets.top }} className="flex-row items-center gap-3 px-5 pb-2 pt-3">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Back"
        hitSlop={12}
        onPress={back}
        className="size-10 items-center justify-center rounded-full bg-surface-muted active:opacity-70"
      >
        <Icon name="chevronLeft" size={20} />
      </Pressable>
      <View className="flex-1">
        <Text variant="subtitle" accessibilityRole="header" numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="caption" tone="muted" numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {trailing}
    </View>
  );
}
