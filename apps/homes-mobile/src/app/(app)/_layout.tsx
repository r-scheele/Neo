import { Slot } from "expo-router";
import { View } from "react-native";

import { HandoffTabBar } from "@/components/homes/tab-bar";

// Five tabs, matching the shipped design: Home, Search, Listings, Connections,
// More. The bar is the handoff's own 49 pt bar, not the platform tab bar.
export default function AppLayout() {
  return (
    <View className="flex-1 bg-surface">
      <Slot />
      <HandoffTabBar />
    </View>
  );
}
