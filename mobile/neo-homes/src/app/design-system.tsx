import { Stack, useLocalSearchParams } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { View } from "react-native";

import { DesignSystemGallery } from "@/features/homes/entry-flow/design-system-gallery";

/**
 * The internal design-system gallery from the handoff (system/design-system).
 *
 * One page carries the eleven handoff frames: colour tokens, type scale,
 * spacing/radii/shadows, buttons, fields and OTP, controls, feedback, icons,
 * lists/cards/timeline/media, navigation and sheet, motion, and the legacy
 * section that retires the old Roam stay/book/ask/policies screens.
 *
 * Screenshot aid: `?y=<offset>` lands on a section, as before.
 */
export default function DesignSystem() {
  const { y } = useLocalSearchParams<{ y?: string }>();
  const offset = y ? Number(y) : undefined;
  return (
    <View className="flex-1 bg-surface">
      <Stack.Screen options={{ headerShown: false }} />
      <StatusBar style="dark" />
      <DesignSystemGallery initialY={Number.isFinite(offset) ? offset : undefined} />
    </View>
  );
}
