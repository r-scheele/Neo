import { useLocalAuth } from "@/lib/auth/local-session";
import { StatusBar } from "expo-status-bar";
import { useCallback, useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter } from "expo-router";

import { IconTile, ListGroup, ListRow, Pill } from "@/components/homes/handoff";
import { IconButton, Text } from "@/components/ui";
import { formatHomesStatus } from "@/lib/homes/format";

/**
 * Homes has no bookings or payments. This screen shows the visits a
 * participant arranged, which is the only trip-like record the domain owns.
 */
export default function Visits() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { overview, refreshSession } = useLocalAuth();
  const [refreshing, setRefreshing] = useState(false);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshSession();
    } finally {
      setRefreshing(false);
    }
  }, [refreshSession]);

  const visits = overview?.visits ?? [];

  return (
    <ScrollView
      className="flex-1 bg-surface"
      contentContainerClassName="px-5 pb-16"
      contentInsetAdjustmentBehavior="never"
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
    >
      <StatusBar style="dark" />
      <View style={{ paddingTop: insets.top + 8 }}>
        <IconButton icon="chevronLeft" variant="outline" size="nav" accessibilityLabel="Back" onPress={() => router.back()} />
      </View>

      <Text variant="display" accessibilityRole="header" className="mt-4">
        Visits
      </Text>
      <Text tone="muted" className="mt-2">
        Visits you arrange with a lister or an inspection agent appear here.
      </Text>

      {visits.length === 0 ? (
        <View className="items-center px-2 pt-20">
          <IconTile icon="calendar" size={64} variant="lavender" />
          <Text variant="title" className="mt-6">
            No visits yet
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => router.replace("/search")}
            className="mt-6 h-14 w-full items-center justify-center rounded-full border border-border bg-surface active:opacity-80"
          >
            <Text variant="button">Find an apartment</Text>
          </Pressable>
        </View>
      ) : (
        <View className="mt-6">
          <ListGroup>
            {visits.map((visit, index) => (
              <ListRow
                key={visit.id}
                first={index === 0}
                icon="calendar"
                title={`Visit ${formatHomesStatus(visit.status).toLowerCase()}`}
                subtitle={visit.slotAt ? new Date(visit.slotAt).toLocaleString("en-GB") : visit.chargesText}
                trailing={<Pill label={formatHomesStatus(visit.status)} tone="info" />}
              />
            ))}
          </ListGroup>
        </View>
      )}
    </ScrollView>
  );
}
