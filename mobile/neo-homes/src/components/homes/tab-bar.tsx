import { usePathname, useRouter } from "expo-router";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Icon, Text, type IconName } from "@/components/ui";

// The shipped tab bar: 49 pt of icon + label over the home indicator, white
// translucent, one hairline top border. It deliberately replaces the platform
// tab bar so the app keeps the handoff geometry on every iOS version.
const TABS: { route: string; label: string; icon: IconName; selected: IconName }[] = [
  { route: "/home", label: "Home", icon: "home", selected: "homeFill" },
  { route: "/search", label: "Search", icon: "search", selected: "search" },
  { route: "/listings", label: "Listings", icon: "listings", selected: "listingsFill" },
  { route: "/connections", label: "Connections", icon: "people", selected: "peopleFill" },
  { route: "/more", label: "More", icon: "more", selected: "more" },
];

export function HandoffTabBar() {
  const router = useRouter();
  const pathname = usePathname();
  const insets = useSafeAreaInsets();

  return (
    <View
      accessibilityRole="tablist"
      className="absolute inset-x-0 bottom-0 flex-row border-t border-border bg-surface px-1"
      style={{ paddingBottom: insets.bottom }}
    >
      {TABS.map((tab) => {
        const active = pathname === tab.route || pathname.startsWith(`${tab.route}/`);
        return (
          <Pressable
            key={tab.route}
            accessibilityRole="tab"
            accessibilityLabel={tab.label}
            accessibilityState={{ selected: active }}
            onPress={() => router.replace(tab.route as never)}
            className="flex-1 items-center justify-center gap-0.5 pb-1 pt-1.5 active:opacity-70"
          >
            <Icon name={active ? tab.selected : tab.icon} size={24} tone={active ? "ink" : "subtle"} />
            <Text
              variant="footnote"
              tone={active ? "ink" : "subtle"}
              className={active ? "font-jakarta-semibold" : "font-jakarta-medium"}
            >
              {tab.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
