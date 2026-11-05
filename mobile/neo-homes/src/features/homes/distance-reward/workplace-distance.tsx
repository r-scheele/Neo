import { useRouter } from "expo-router";
import { View } from "react-native";

import { Alert, Button, Skeleton, Text } from "@/components/ui";
import type { HomesWorkplaceComparison } from "./contracts";
import { useLocalAuth } from "@/lib/auth/local-session";
import { useHomesWorkplaceComparisons } from "./query";

export function HomesWorkplaceDistance({ comparison }: { comparison: HomesWorkplaceComparison }) {
  return <View className="gap-2 rounded-2xl border border-border p-4">
    <Text variant="subtitle">{comparison.publicApartmentLabel}</Text>
    <Text variant="subtitle">Distance from {comparison.workplaceLabel}</Text>
    <Text variant="title">{comparison.distanceKm === null ? "Location needed" : comparison.approximate && comparison.distanceKm === 0 ? "Same approximate public area" : `${comparison.distanceKm.toLocaleString("en-NG", { maximumFractionDigits: 2 })} km`}</Text>
    <Text variant="caption" tone="muted">{comparison.approximate ? "Approximate apartment location" : "Property location after mutual consent"}</Text>
    <Text variant="footnote" tone="muted">{comparison.explanation}</Text>
    {comparison.approximate && comparison.distanceKm === 0 && <Text variant="footnote" tone="muted">The exact property distance in km is private. Apartments within this public area cannot be ranked reliably by distance.</Text>}
  </View>;
}

/** The apartment and match screens can mount this without changing their cost cards. */
export function HomesMatchWorkplaceDistance({ matchId }: { matchId: string }) {
  const { session } = useLocalAuth();
  return <HomesMatchWorkplaceDistanceContent key={`${session?.sessionId ?? "guest"}:${matchId}`} matchId={matchId} />;
}
function HomesMatchWorkplaceDistanceContent({ matchId }: { matchId: string }) {
  const router = useRouter();
  const { comparisons, loading, failure, refresh } = useHomesWorkplaceComparisons(matchId);
  const comparison = comparisons[0];
  return <View className="gap-2">
    {loading ? <Skeleton className="h-32 rounded-2xl" /> : failure ? <><Alert message={failure} tone="danger" /><Button title="Retry workplace distance" variant="secondary" onPress={refresh} /></>
      : comparison ? <HomesWorkplaceDistance comparison={comparison} /> : <Text tone="muted">Add a private workplace to compare this apartment.</Text>}
    <Button title="Manage workplace" variant="secondary" onPress={() => router.push("/homes/workplace" as never)} />
  </View>;
}
