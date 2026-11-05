import { useLocalAuth } from "@/lib/auth/local-session";
import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";


import { IconTile, SettingsList, StatsCard } from "@/components/homes/handoff";
import { Alert, Avatar, Button, IconButton, Text } from "@/components/ui";
import { pickProfilePhoto, type ProfilePhoto } from "@/lib/profile-photo";
import { LocalApiError } from "@/lib/local-api";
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
        {user ? <ProfilePhotoEditor key={user.id} imageUrl={user.imageUrl} name={name} /> : <Avatar name={name} size="lg" />}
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

function ProfilePhotoEditor({ imageUrl, name }: { imageUrl: string | null; name: string }) {
  const { saveProfilePhoto } = useLocalAuth();
  const [photo, setPhoto] = useState<ProfilePhoto | null>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const choose = async () => {
    setPicking(true);
    setError(undefined);
    setSaved(false);
    try {
      const chosen = await pickProfilePhoto();
      if (chosen) setPhoto(chosen);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not open your photos. Try again.");
    } finally { setPicking(false); }
  };
  const save = async () => {
    if (!photo || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await saveProfilePhoto(photo);
      setPhoto(null);
      setSaved(true);
    } catch (failure) {
      setError(failure instanceof LocalApiError && failure.status === 400
        ? "That photo could not be read. Choose a JPG, PNG or WebP photo up to 5 MB."
        : "Could not confirm your photo was saved. Check your connection and try again.");
    } finally { setBusy(false); }
  };
  return <View className="w-full items-center gap-3">
    <Avatar imageUrl={photo ? `data:${photo.contentType};base64,${photo.dataBase64}` : imageUrl} name={name} size="lg" />
    <Button title={imageUrl ? "Change photo" : "Add photo"} size="sm" variant="secondary" disabled={busy || picking} onPress={() => void choose()} />
    {photo ? <>
      <Text variant="caption" tone="muted">Preview. Save to update your profile photo.</Text>
      <Button title={error ? "Retry save" : "Save photo"} size="sm" loading={busy} onPress={() => void save()} />
      <Button title="Cancel" size="sm" variant="secondary" disabled={busy} onPress={() => { setPhoto(null); setError(undefined); }} />
    </> : null}
    {busy ? <View accessibilityRole="progressbar" accessibilityLabel="Uploading and saving photo"><Text accessibilityLiveRegion="polite">Uploading and saving photo…</Text></View> : null}
    {saved ? <Text accessibilityLiveRegion="polite">Photo saved.</Text> : null}
    {error ? <Alert tone="danger" message={error} /> : null}
  </View>;
}
