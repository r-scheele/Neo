import { useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SettingsList } from "@/components/homes/handoff";
import { Alert, IconButton, Text } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";

export default function Settings() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { isSignedIn, signOut } = useLocalAuth();
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState(false);
  const leave = async () => {
    setSigningOut(true);
    setError(false);
    try { await signOut(); router.replace("/onboarding"); }
    catch { setError(true); }
    finally { setSigningOut(false); }
  };
  return <View className="flex-1 bg-surface" style={{ paddingTop: insets.top + 8 }}><ScrollView className="flex-1" contentContainerClassName="gap-4 px-5 pb-16">
    <StatusBar style="dark" />
    <IconButton icon="chevronLeft" variant="outline" size="nav" accessibilityLabel="Back" onPress={() => router.canGoBack() ? router.back() : router.replace(isSignedIn ? "/home" : "/browse")} />
    <Text variant="heading" accessibilityRole="header">Settings</Text>
    {isSignedIn ? <>
      <Text variant="title">Account</Text>
      <SettingsList items={[{ icon: "person", label: "Personal info", route: "/account/personal-info" }]} />
      <Text variant="title">Notifications and alerts</Text>
      <SettingsList items={[
        { icon: "bell", label: "Notification preferences", route: "/homes/privacy-notifications/settings" },
        { icon: "search", label: "Matching requests and consent", route: "/homes/privacy-notifications/alerts" },
      ]} />
      <Text variant="caption" tone="muted">Match alert preferences apply to automatic WhatsApp alerts too. Each request also needs your consent. Browsing does not enable alerts.</Text>
    </> : <Text tone="muted">You can browse apartments and read help and privacy information without signing in.</Text>}
    <Text variant="title">Privacy and data</Text>
    <SettingsList items={[{ icon: "lock", label: "Privacy and existing data controls", route: "/account/privacy" }]} />
    <Text variant="title">Help and support</Text>
    <SettingsList items={[{ icon: "help", label: "Help and support", route: "/account/help" }]} />
    {error ? <Alert tone="danger" message="Couldn’t sign out. Check your connection and try again." /> : null}
    {isSignedIn ? <Pressable accessibilityRole="button" disabled={signingOut} onPress={() => void leave()} className="min-h-11 items-center justify-center active:opacity-70">
      <Text variant="button" tone="danger">{signingOut ? "Signing out…" : "Sign out"}</Text>
    </Pressable> : null}
  </ScrollView></View>;
}
