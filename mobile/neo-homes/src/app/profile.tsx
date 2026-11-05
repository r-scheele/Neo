import { useLocalAuth } from "@/lib/auth/local-session";
import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";


import { IconTile, SettingsList, StatsCard } from "@/components/homes/handoff";
import { Avatar, IconButton, Text } from "@/components/ui";
import { displayName } from "@/lib/profile";


/**
 * The signed-in participant. The account is the WhatsApp participant, so the
 * profile shows the canonical masked number and the records that belong to it.
 */
export default function Profile() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { user, overview } = useLocalAuth();
  const name = displayName(user);

  return (
    <ScrollView
      className="flex-1 bg-surface"
      contentContainerClassName="px-5 pb-16"
      contentInsetAdjustmentBehavior="never"
    >
      <StatusBar style="dark" />

      <View className="flex-row items-center justify-between" style={{ paddingTop: insets.top + 8 }}>
        <IconButton
          icon="chevronLeft"
          variant="outline"
          size="nav"
          accessibilityLabel="Back"
          onPress={() => router.back()}
        />
        <IconButton
          icon="settings"
          variant="outline"
          size="nav"
          accessibilityLabel="Settings"
          onPress={() => router.push("/settings")}
        />
      </View>

      <View className="mt-4 items-center">
        <Avatar
          imageUrl={user?.hasImage ? user.imageUrl : null}
          name={name}
          size="lg"
        />
        <Text variant="heading" className="mt-4 text-center">
          {name || "Your profile"}
        </Text>
        <Text tone="muted" className="mt-1">
          Neo member
        </Text>
        <Text tone="muted" className="mt-1 tabular-nums">
          {overview?.maskedPhone ?? user?.canonicalPhone ?? "Connected"}
        </Text>
      </View>

      <View className="mt-8">
        <StatsCard
          items={[
            { label: "Searches", value: overview?.counts.searches ?? 0 },
            { label: "Listings", value: overview?.counts.listings ?? 0 },
            { label: "Matches", value: overview?.counts.matches ?? 0 },
          ]}
        />
      </View>

      <Text variant="body" tone="muted" className="mt-8 mb-2">
        Account
      </Text>
      <SettingsList
        items={[{ icon: "person", label: "Personal info", route: "/account/personal-info" }]}
      />

      <View className="mt-6 flex-row gap-3 rounded-lg bg-surface-muted p-4">
        <IconTile icon="chat" />
        <View className="flex-1">
          <Text variant="body" className="font-jakarta-semibold">
            Signed in with WhatsApp
          </Text>
          <Text variant="caption" tone="muted" className="mt-1">
            {overview?.maskedPhone ?? user?.canonicalPhone ?? "Connected"} is the Neo participant behind this account. Searches, listings, matches and visits are the same ones you created on WhatsApp.
          </Text>
          {user?.isStaff ? (
            <Text variant="caption" tone="muted" className="mt-2">
              Staff access: {user.staffRole ?? "staff"}
            </Text>
          ) : null}
        </View>
      </View>

    </ScrollView>
  );
}
