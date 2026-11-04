import { useRouter } from "expo-router";
import { useState } from "react";
import { RefreshControl, ScrollView, View } from "react-native";

import { Alert, Button, EmptyState, IconButton, SegmentedControl, Skeleton, Text } from "@/components/ui";
import { useHomesWorkplaceComparisons } from "@/features/homes/distance-reward/query";
import { HomesWorkplaceDistance } from "@/features/homes/distance-reward/workplace-distance";
import { useLocalAuth } from "@/lib/auth/local-session";

export default function HomesWorkplaceComparisonScreen() {
  const { session } = useLocalAuth();
  return <HomesWorkplaceComparisonContent key={session?.sessionId ?? "guest"} />;
}
function HomesWorkplaceComparisonContent() {
  const router = useRouter();
  const [sort, setSort] = useState("default");
  const { comparisons, loading, failure, refresh } = useHomesWorkplaceComparisons(undefined, sort);
  return <ScrollView className="flex-1 bg-surface" contentContainerClassName="gap-4 px-5 pt-14 pb-10" refreshControl={<RefreshControl refreshing={loading && !!comparisons.length} onRefresh={refresh} />}>
    <View className="flex-row items-center justify-between"><Text variant="title">Workplace comparison</Text><IconButton icon="close" accessibilityLabel="Close comparison" onPress={() => router.back()} /></View>
    <Text tone="muted">Compare your relevant apartments in kilometres. Straight-line distance is not a driving route or travel time.</Text>
    <SegmentedControl options={[{ value: "default", label: "Latest" }, { value: "distance", label: "Nearest workplace" }]} value={sort} onChange={setSort} />
    {failure && <><Alert message={failure} tone="danger" /><Button title="Try again" onPress={refresh} /></>}
    {loading && !comparisons.length ? <Skeleton className="h-48 rounded-2xl" /> : !comparisons.length && !failure ? <EmptyState icon="map" title="Nothing to compare yet" message="Save your workplace and check your apartment matches." />
      : comparisons.map((comparison) => <View key={comparison.matchId} className="gap-2"><HomesWorkplaceDistance comparison={comparison} /><Button title="Open apartment" variant="secondary" onPress={() => router.push(`/homes/maps-details/apartment/${comparison.matchId}` as never)} /></View>)}
    <Button title="Manage workplace" variant="secondary" onPress={() => router.push("/homes/workplace" as never)} />
  </ScrollView>;
}
