import { StatusBar } from "expo-status-bar";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { FlatList, Pressable, RefreshControl, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { PhotoSlot } from "@/components/homes/handoff";
import { Alert, Button, EmptyState, Icon, IconButton, Skeleton, Text } from "@/components/ui";
import { formatNaira } from "@/features/homes/listings/format";
import { GenerativeScreenView, type MatchExplanationData as MatchData } from "@/features/homes/search-agent/cards";
import { useSearchAgent } from "@/features/homes/search-agent/use-search-agent";
import { useHomesWorkplaceComparisons } from "@/features/homes/distance-reward/query";
import { HomesWorkplaceDistance } from "@/features/homes/distance-reward/workplace-distance";
import { cn } from "@/lib/cn";

// Features 12, 14 and 15, rendered with the shipped match card.
export default function MyMatchesScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const agent = useSearchAgent({ onNavigate: (route) => router.push(route as never) });
  const workplaces = useHomesWorkplaceComparisons();
  const [query, setQuery] = useState("");
  const [sortDescending, setSortDescending] = useState(true);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const load = agent.loadMatches;
  useFocusEffect(useCallback(() => { void load(); }, [load]));

  const allCards = useMemo(() => {
    const seen = new Set<string>();
    const merged = [...(agent.screen?.cards ?? []), ...agent.cards];
    return merged.filter((card) => (seen.has(card.id) ? false : (seen.add(card.id), true)));
  }, [agent.screen, agent.cards]);

  const matches = useMemo(() => {
    const cards = allCards.filter((card) => card.type === "match_explanation_card");
    const filtered = cards.filter((card) => {
      const data = card.data as unknown as MatchData;
      const needle = query.trim().toLowerCase();
      if (!needle) return true;
      return `${data.apartmentType} ${data.areaLabel}`.toLowerCase().includes(needle);
    });
    return filtered.sort((left, right) => {
      const a = (left.data as unknown as MatchData).annualTotalMinorUnits;
      const b = (right.data as unknown as MatchData).annualTotalMinorUnits;
      return sortDescending ? b - a : a - b;
    });
  }, [allCards, query, sortDescending]);

  const otherCards = allCards.filter((card) => card.type !== "match_explanation_card");

  return (
    <FlatList
      className="flex-1 bg-surface"
      contentContainerClassName="px-5 pb-28"
      refreshControl={<RefreshControl refreshing={agent.refreshing} onRefresh={() => void agent.refreshMatches()} />}
      ListHeaderComponent={
        <>
          <StatusBar style="dark" />

          <View style={{ paddingTop: insets.top + 8 }}>
            <IconButton
              icon="chevronLeft"
              variant="outline"
              size="nav"
              accessibilityLabel="Back"
              onPress={() => (router.canGoBack() ? router.back() : router.replace("/homes/search-agent"))}
            />
          </View>

          <Text tone="muted" className="mt-2">
            Possible matches have costs still to confirm. Exact addresses and contacts stay private.
          </Text>

          {agent.error ? <Alert message={agent.error} tone="danger" onDismiss={agent.clearError} className="mt-4" /> : null}
          {agent.notice ? <Alert message={agent.notice} onDismiss={agent.clearNotice} className="mt-4" /> : null}
          <Button title="Compare workplace distance" variant="secondary" onPress={() => router.push("/homes/workplace-comparison" as never)} />
          <Button title="Your mover thank-yous" variant="secondary" onPress={() => router.push("/homes/mover-thank-you" as never)} />
          {workplaces.failure && <Alert message={workplaces.failure} tone="danger" />}

          <View className="mt-6 flex-row items-center gap-3">
            <View className="h-14 flex-1 flex-row items-center gap-3 rounded-xl border border-border px-4">
              <Icon name="search" size={22} tone="subtle" />
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder="Search"
                placeholderTextColor="#9AA1B4"
                accessibilityLabel="Search matches"
                className="h-14 flex-1 font-jakarta text-body text-ink"
              />
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={sortDescending ? "Highest rent first" : "Lowest rent first"}
              onPress={() => setSortDescending((value) => !value)}
              className="size-14 items-center justify-center rounded-full border border-border active:opacity-70"
            >
              <Icon name="sort" size={22} tone="ink" />
            </Pressable>
          </View>
        </>
      }
      data={matches}
      keyExtractor={(card) => card.id}
      initialNumToRender={4}
      windowSize={5}
      // On by default on Android, where it can leave rows blank after a fast scroll.
      removeClippedSubviews={false}
      renderItem={({ item: card, index }) => {
        const data = card.data as unknown as MatchData;
        const workplace = workplaces.comparisons.find((comparison) => comparison.matchId === data.matchId);
        const isOpen = !!expanded[card.id];
        const details = card.actions?.find((action) => action.id === "details");
        const decline = card.actions?.find((action) => action.id === "decline");
        return (
          <View className={cn("rounded-lg border border-border bg-surface p-4", index === 0 ? "mt-6" : "mt-4")}>
            {workplace && <HomesWorkplaceDistance comparison={workplace} />}
            <View className="flex-row gap-4">
              <PhotoSlot width={120} height={150} />
              <View className="min-w-0 flex-1">
                <Text variant="body" className="mt-1" numberOfLines={2}>
                  {data.apartmentType} · {data.areaLabel}
                </Text>
                {data.availableFrom ? (
                  <Text variant="caption" tone="muted" className="mt-1">
                    Available {formatDate(data.availableFrom)}
                  </Text>
                ) : null}
                {data.status !== "eligible" ? (
                  <Text variant="caption" className="mt-2 text-info">
                    Interest sent
                  </Text>
                ) : null}
              </View>
            </View>

            <View className="mt-4 gap-1">
              <Text variant="label">{data.costsComplete ? "Total package" : "Possible match. Total package not confirmed"}</Text>
              <Text variant="cardTitle" className="tabular-nums">
                {data.costsComplete ? formatNaira(data.knownUpfrontMinorUnits) : `Known included charges: ${formatNaira(data.knownUpfrontMinorUnits)}`}
              </Text>
              <Text variant="caption" tone="muted">Annual rent: {formatNaira(data.annualTotalMinorUnits)}</Text>
              {!data.costsComplete ? <Text variant="footnote">Lister to confirm: {data.costUnknowns.join("; ") || "remaining mandatory charges"}.</Text> : null}
            </View>

            <Button
              title="Apartment details"
              trailingIcon="arrowRight"
              className="mt-4"
              onPress={() => details && agent.runAction(details)}
            />
            {decline ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => agent.runAction(decline)}
                className="mt-2 min-h-11 items-center justify-center active:opacity-70"
              >
                <Text variant="button">Not for me</Text>
              </Pressable>
            ) : null}

            <View className="mt-3 border-t border-border">
              <Pressable
                accessibilityRole="button"
                onPress={() => setExpanded((current) => ({ ...current, [card.id]: !isOpen }))}
                className="min-h-12 flex-row items-center justify-between"
              >
                <Text variant="body" className="font-jakarta-semibold">
                  Why this matches
                </Text>
                <Icon name="chevronDown" size={20} tone="ink" />
              </Pressable>
              {isOpen ? (
                <View className="gap-3 pb-2">
                  {data.checks.map((check) => (
                    <View key={check.label} className="flex-row gap-2.5">
                      <Icon
                        name={check.met === true ? "checkCircle" : check.met === false ? "close" : "minus"}
                        size={18}
                        tone={check.met === true ? "success" : check.met === false ? "danger" : "subtle"}
                      />
                      <View className="flex-1">
                        <Text variant="caption" className="font-jakarta-semibold">
                          {check.label}
                        </Text>
                        <Text variant="caption" tone="muted">
                          {check.detail}
                        </Text>
                      </View>
                    </View>
                  ))}
                </View>
              ) : null}
            </View>
          </View>
        );
      }}
      ListEmptyComponent={
        agent.loading && allCards.length === 0 ? (
          <View className="mt-6 gap-4">
            <Skeleton className="h-72 rounded-lg" />
            <Skeleton className="h-72 rounded-lg" />
          </View>
        ) : agent.screen?.state === "empty" || (!agent.loading && otherCards.length === 0) ? (
          <EmptyState
            icon="searchOff"
            title="No matches yet"
            message={agent.screen?.stateMessage ?? "No apartments match your active searches yet."}
            action={{ title: "My searches", onPress: () => router.push("/homes/search-agent/searches") }}
            className="mt-16"
          />
        ) : agent.screen ? (
          <View className="mt-6">
            <GenerativeScreenView screen={{ ...agent.screen, cards: otherCards }} onAction={agent.runAction} busy={agent.busy} />
          </View>
        ) : null
      }
    />
  );
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}
