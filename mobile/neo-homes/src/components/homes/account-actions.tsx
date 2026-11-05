import { useRouter } from "expo-router";
import { Pressable, View } from "react-native";
import { Avatar, IconButton } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";

export function AccountActions() {
  const router = useRouter();
  const { user, isSignedIn } = useLocalAuth();
  return <View className="flex-row items-center gap-3">
    <IconButton icon="settings" variant="outline" size="nav" accessibilityLabel="Settings" onPress={() => router.push("/settings")} />
    <Pressable accessibilityRole="button" accessibilityLabel={isSignedIn ? "Open profile" : "Sign in to open profile"}
      onPress={() => router.push(isSignedIn ? "/profile" : "/sign-in")} className="min-h-11 min-w-11 items-center justify-center rounded-full active:opacity-70">
      <Avatar imageUrl={user?.hasImage ? user.imageUrl : null} name={user?.firstName} size="sm" />
    </Pressable>
  </View>;
}
