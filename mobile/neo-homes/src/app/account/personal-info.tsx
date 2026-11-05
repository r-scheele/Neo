import { useLocalAuth } from "@/lib/auth/local-session";
import * as Haptics from "expo-haptics";
import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Alert, Button, Icon, IconButton, Text } from "@/components/ui";
import { cn } from "@/lib/cn";
import { posthog } from "@/lib/posthog";
import { guestLocation, MAX_LOCATION, MAX_NAME } from "@/lib/profile";

// The guest's name and location are saved to the local server.
export default function PersonalInfo() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { user, updateProfile } = useLocalAuth();
  const initial = {
    firstName: user?.firstName ?? "",
    lastName: user?.lastName ?? "",
    location: guestLocation(user) ?? "",
  };
  const [values, setValues] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const next = { firstName: values.firstName.trim(), lastName: values.lastName.trim(), location: values.location.trim() };
  const nameChanged = next.firstName !== initial.firstName || next.lastName !== initial.lastName;
  const locationChanged = next.location !== initial.location;
  const missingName = next.firstName.length === 0;

  const back = () => (router.canGoBack() ? router.back() : router.replace("/profile"));
  const edit = (field: keyof typeof values) => (text: string) => {
    setFailed(false);
    setValues((v) => ({ ...v, [field]: text }));
  };

  const save = async () => {
    if (!user || saving || missingName || (!nameChanged && !locationChanged)) return;
    setSaving(true);
    setFailed(false);
    try {
      await updateProfile(next.firstName, next.lastName, next.location);
      // Which fields changed, never what the guest typed.
      posthog?.capture("profile_updated", { name: nameChanged, location: locationChanged });
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      back();
    } catch {
      // The draft stays so the guest can try again.
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const pristine = !nameChanged && !locationChanged && values.firstName === initial.firstName && values.lastName === initial.lastName;
  const canSave = !pristine && !saving && !missingName;

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerClassName="px-5 pb-8"
          contentContainerStyle={{ paddingTop: insets.top + 8 }}
          contentInsetAdjustmentBehavior="never"
        >
          <IconButton icon="chevronLeft" variant="outline" size="nav" accessibilityLabel="Back" onPress={back} />

          <Text variant="heading" accessibilityRole="header" className="mt-4">
            Personal info
          </Text>

          {failed ? (
            <Alert tone="danger" message="Couldn’t save your changes. Try again." onDismiss={() => setFailed(false)} className="mt-4" />
          ) : null}

          <View className="mt-6 gap-5">
            <Field
              label="First name"
              placeholder="Amina"
              value={values.firstName}
              onChangeText={edit("firstName")}
              editable={!saving}
              maxLength={MAX_NAME}
              autoCapitalize="words"
              autoComplete="given-name"
              textContentType="givenName"
              returnKeyType="next"
              invalid={missingName}
            />
            <Field
              label="Last name"
              placeholder=""
              value={values.lastName}
              onChangeText={edit("lastName")}
              editable={!saving}
              maxLength={MAX_NAME}
              autoCapitalize="words"
              autoComplete="family-name"
              textContentType="familyName"
              returnKeyType="next"
            />
            <Field
              label="Location"
              placeholder="City, region"
              icon="pin"
              value={values.location}
              onChangeText={edit("location")}
              editable={!saving}
              maxLength={MAX_LOCATION}
              autoCapitalize="words"
              textContentType="addressCityAndState"
              returnKeyType="done"
              onSubmitEditing={save}
            />
            <View>
              <Field label="Email" icon="mail" value={user?.email ?? ""} editable={false} placeholder="" />
              <Text variant="caption" tone="muted" className="mt-2">
                Email changes aren’t available in Neo yet.
              </Text>
            </View>
          </View>
          {missingName ? (
            <Text variant="caption" tone="danger" className="mt-3">
              Add your first name to save.
            </Text>
          ) : null}
        </ScrollView>

        <View className="border-t border-border bg-surface px-5 pt-3" style={{ paddingBottom: insets.bottom + 8 }}>
          <Button title="Save" loading={saving} disabled={!canSave} onPress={() => void save()} />
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}

function Field({
  label,
  icon,
  invalid,
  ...props
}: React.ComponentProps<typeof TextInput> & {
  label: string;
  icon?: "pin" | "mail";
  invalid?: boolean;
}) {
  return (
    <View>
      <Text variant="caption" className="font-jakarta-semibold">
        {label}
      </Text>
      <View
        className={cn(
          "mt-1.5 h-14 flex-row items-center gap-3 rounded-md border bg-surface px-4",
          invalid ? "border-danger" : "border-border",
          props.editable === false && "bg-surface-muted",
        )}
      >
        {icon ? <Icon name={icon} size={20} tone="subtle" /> : null}
        <TextInput
          className="h-14 flex-1 font-jakarta text-body text-ink placeholder:text-ink-subtle"
          placeholderTextColor="#9AA1B4"
          accessibilityLabel={label}
          {...props}
        />
      </View>
    </View>
  );
}
