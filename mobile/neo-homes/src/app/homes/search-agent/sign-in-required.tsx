import { useRouter } from "expo-router";
import { View } from "react-native";

import { EmptyState, Text } from "@/components/ui";

// The Neo Homes area needs the canonical participant session, so the guard
// sends a signed-out guest here instead of showing any Homes data.
export default function SignInRequired() {
  const router = useRouter();
  return (
    <View className="flex-1 items-center justify-center bg-surface px-6">
      <EmptyState
        icon="person"
        title="Sign in to use Neo"
        message="Neo connects to the same WhatsApp account you use with us. Sign in first and your searches follow you."
        action={{ title: "Sign in", onPress: () => router.replace("/sign-in") }}
        secondaryAction={{ title: "Home", onPress: () => router.replace("/home") }}
      />
      <Text variant="footnote" tone="muted" className="mt-4 text-center">
        Nothing was sent and nothing was shared.
      </Text>
    </View>
  );
}
