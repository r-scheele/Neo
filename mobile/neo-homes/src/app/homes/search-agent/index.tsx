import { StatusBar } from "expo-status-bar";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { RefreshControl, ScrollView, View } from "react-native";

import { IconTile } from "@/components/homes/handoff";
import { AccountActions } from "@/components/homes/account-actions";
import { Alert, Button, IconButton, Text } from "@/components/ui";
import { searchAgentApi } from "@/features/homes/search-agent/api";

// Feature 1: the Neo Homes home. Three choices, no prose menu.
const OPTIONS = [
  {
    id: "find",
    icon: "search" as const,
    title: "Find an apartment",
    description: "Tell Neo what you need and review it before anything starts.",
    route: "/homes/search-agent/create",
  },
  {
    id: "list",
    icon: "home" as const,
    title: "List an apartment",
    description: "You are moving out, or you represent the person who is.",
    route: "/homes/listings/draft",
  },
  {
    id: "help",
    icon: "help" as const,
    title: "Help",
    description: "How listing, matching, consent and introductions work.",
    route: "/homes/privacy-notifications/help",
  },
];

export default function HomesHome() {
  const router = useRouter();
  const [counts, setCounts] = useState<{ searches: number; active: number }>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [unavailable, setUnavailable] = useState<string>();

  const load = useCallback(async () => {
    try {
      const bootstrap = await searchAgentApi.bootstrap();
      setCounts({ searches: bootstrap.home?.searchesCount ?? 0, active: bootstrap.home?.activeCount ?? 0 });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Neo could not load your account.");
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(useCallback(() => {
    let active = true;
    searchAgentApi
      .bootstrap()
      .then((bootstrap) => {
        if (!active) return;
        setCounts({ searches: bootstrap.home?.searchesCount ?? 0, active: bootstrap.home?.activeCount ?? 0 });
        setError(undefined);
      })
      .catch((failure: Error) => {
        if (!active) return;
        setError(failure.message || "Neo could not load your account.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []));

  const open = (route: string) => {
    try {
      router.push(route as never);
    } catch {
      setUnavailable("That part of Neo is still being connected to the canonical backend.");
    }
  };

  return (
    <ScrollView
      className="flex-1 bg-surface"
      contentContainerClassName="px-5 pt-18 pb-28"
      refreshControl={<RefreshControl refreshing={loading} onRefresh={() => { setLoading(true); setError(undefined); void load(); }} />}
    >
      <StatusBar style="dark" />

      <View className="mb-4">
        <IconButton icon="chevronLeft" variant="outline" size="nav" accessibilityLabel="Back"
          onPress={() => router.canGoBack() ? router.back() : router.replace("/home")} />
      </View>

      <View className="flex-row items-center justify-between">
        <Text variant="caption" tone="muted">
          {counts ? `${counts.searches} search${counts.searches === 1 ? "" : "es"} · ${counts.active} active` : "Apartments, without the noise."}
        </Text>
        <AccountActions />
      </View>

      {error ? <Alert message={error} tone="danger" onDismiss={() => setError(undefined)} className="mt-4" /> : null}
      {unavailable ? <Alert message={unavailable} tone="danger" onDismiss={() => setUnavailable(undefined)} className="mt-4" /> : null}

      <View className="mt-6 gap-3">
        {OPTIONS.map((option) => (
          <View key={option.id} className="rounded-lg border border-border bg-surface p-5">
            <View className="flex-row items-start gap-4">
              <IconTile icon={option.icon} size={64} variant="lavender" />
              <Text variant="body" className="flex-1 pt-1">
                {option.description}
              </Text>
            </View>
            <Button
              title={option.title}
              variant="secondary"
              size="sm"
              className="mt-3"
              onPress={() => open(option.route)}
            />
          </View>
        ))}
      </View>

      <View className="mt-5 gap-3">
        <Button title="My searches" variant="secondary" size="sm" onPress={() => open("/homes/search-agent/searches")} />
        <Button title="My matches" variant="secondary" size="sm" onPress={() => open("/homes/search-agent/matches")} />
      </View>
    </ScrollView>
  );
}
