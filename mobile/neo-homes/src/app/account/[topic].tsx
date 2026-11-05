import { StatusBar } from "expo-status-bar";
import { Redirect, useLocalSearchParams, useRouter } from "expo-router";
import HomesHelpScreen from "@/app/homes/privacy-notifications/help";
import HomesPrivacyScreen from "@/app/homes/privacy-notifications/privacy";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { IconTile } from "@/components/homes/handoff";
import { Button, IconButton, Text } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";

// Profile rows whose features don't exist yet.
export default function AccountTopic() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { topic } = useLocalSearchParams<{ topic?: string }>();
  const { isSignedIn } = useLocalAuth();
  if (topic === "help") return <HomesHelpScreen />;
  if (topic === "privacy") return <HomesPrivacyScreen />;
  if (!isSignedIn) return <Redirect href="/sign-in" />;

  const back = () => (router.canGoBack() ? router.back() : router.replace("/profile"));

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <View className="absolute left-5 z-10" style={{ top: insets.top + 8 }}>
        <IconButton icon="chevronLeft" variant="outline" size="nav" accessibilityLabel="Back" onPress={back} />
      </View>
      <View className="flex-1 items-center justify-center px-10" style={{ paddingBottom: insets.bottom }}>
        <IconTile icon="hourglass" size={64} variant="lavender" />
        <Text variant="title" accessibilityRole="header" className="mt-6 text-center">
          Coming soon
        </Text>
        <Text tone="muted" className="mt-3 text-center">
          This part of Neo isn’t open yet. Your Homes account still works.
        </Text>
        <Button title="Back to profile" variant="secondary" className="mt-6 w-full" onPress={back} />
      </View>
    </View>
  );
}
