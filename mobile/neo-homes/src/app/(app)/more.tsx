import { StatusBar } from "expo-status-bar";
import { ScrollView, View } from "react-native";

import { SettingsList } from "@/components/homes/handoff";
import { useLocalAuth } from "@/lib/auth/local-session";

export default function More() {
  const { session } = useLocalAuth();
  return (
    <ScrollView
      className="flex-1 bg-surface"
      contentContainerClassName="px-5 pt-16 pb-28"
      contentInsetAdjustmentBehavior="automatic"
    >
      <StatusBar style="dark" />
      <View className="mt-8">
        <SettingsList
          items={[
            ...(session?.isStaff && session.staffRole ? [{ icon: "clipboard" as const, label: "Staff tools", route: "/homes/staff-operations" }] : []),
            { icon: "bell", label: "Alerts and privacy", route: "/homes/privacy-notifications" },
            { icon: "ticket", label: "Access passes", route: "/homes/access-passes" },
            { icon: "clipboard", label: "Inspections", route: "/homes/inspection-trust" },
            { icon: "calendar", label: "Visits", route: "/visits" },
            { icon: "person", label: "Profile", route: "/profile" },
          ]}
        />
      </View>
    </ScrollView>
  );
}
