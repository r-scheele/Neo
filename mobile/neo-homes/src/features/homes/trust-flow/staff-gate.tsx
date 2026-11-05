import { StatusBar } from "expo-status-bar";
import { useRouter } from "expo-router";
import { View } from "react-native";
import type { ReactNode } from "react";

import { Text } from "@/components/ui";
import { useStaffIdentity } from "@/features/homes/staff-operations/session";

import { StaffLoading } from "./staff-action";
import { FlowButton } from "./components";

/** Nothing staff-side renders before the canonical session confirms the role. */
export function StaffGate({ children }: { children: ReactNode }) {
  const router = useRouter();
  const identity = useStaffIdentity();

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      {identity.loading ? (
        <StaffLoading />
      ) : !identity.signedIn || !identity.isStaff ? (
        <View className="flex-1 justify-center gap-4 px-6">
          <Text variant="heading" accessibilityRole="header">
            Staff access only
          </Text>
          <Text tone="muted">Sign in with your authorised Neo staff account to open this area.</Text>
          <FlowButton title="Back to Home" variant="secondary" onPress={() => router.replace("/home" as never)} />
        </View>
      ) : (
        children
      )}
    </View>
  );
}
