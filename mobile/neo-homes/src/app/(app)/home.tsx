import { useLocalAuth } from "@/lib/auth/local-session";
import { useFocusEffect, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useCallback, useState } from "react";
import { AppState, Pressable, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { arrivalGreeting } from "@/lib/profile";

import { Wordmark } from "@/components/brand/wordmark";
import {
  EmptyBlock,
  ListGroup,
  ListRow,
  Pill,
  SectionHeader,
  StatsCard,
} from "@/components/homes/handoff";
import { Alert, Avatar, Icon, Skeleton, Text } from "@/components/ui";
import { formatDistance, formatHomesStatus, formatNairaMinorUnits, formatRentPeriod } from "@/lib/homes/format";

/**
 * Home follows the shipped handoff: one account, one glance at the renter's
 * searches, matches and listings. Navigation lives in the tab bar and More,
 * so this page is a dashboard rather than a stack of action buttons.
 */
export default function Home() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { user, overview, isLoaded, refreshSession } = useLocalAuth();
  const [now, setNow] = useState(() => new Date());
  useFocusEffect(useCallback(() => {
    setNow(new Date());
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") setNow(new Date());
    });
    return () => subscription.remove();
  }, []));
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      await refreshSession();
    } catch {
      setRefreshError("Couldn’t refresh. Showing what you had.");
    } finally {
      setRefreshing(false);
    }
  }, [refreshSession]);

  const search = overview?.searches.find((item) => item.status === "active") ?? overview?.searches[0];
  const match = overview?.matches[0];
  const listing = overview?.listings[0];

  return (
    <ScrollView
      className="flex-1 bg-surface"
      contentContainerClassName="px-5 pb-28"
      contentInsetAdjustmentBehavior="never"
      style={{ paddingTop: insets.top }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
    >
      <StatusBar style="dark" />

      <View className="h-14 flex-row items-center justify-between">
        <Wordmark size="md" />
        <Pressable accessibilityRole="button" accessibilityLabel="Open profile" onPress={() => router.push("/profile")}
          className="min-h-11 min-w-11 items-center justify-center rounded-full active:opacity-70">
          <Avatar imageUrl={user?.hasImage ? user.imageUrl : null} name={user?.firstName} size="sm" />
        </Pressable>
      </View>

      <Text variant="body" className="mt-2">
        {arrivalGreeting(user, now)}
      </Text>
      <Text tone="muted" className="mt-3">
        The same account you use on WhatsApp, with the searches, listings and matches you already have.
      </Text>

      {refreshError ? (
        <Alert tone="danger" message={refreshError} onDismiss={() => setRefreshError(null)} className="mt-4" />
      ) : null}

      {!isLoaded || !overview ? (
        <View className="mt-8 gap-4" accessibilityLabel="Loading your Homes account" accessible>
          <Skeleton className="h-24 rounded-lg" />
          <Skeleton className="h-48 rounded-lg" />
          <Skeleton className="h-48 rounded-lg" />
        </View>
      ) : (
        <>
          <View className="mt-8">
            <StatsCard
              items={[
                { label: "Searches", value: overview.counts.searches, onPress: () => router.push("/homes/search-agent/searches") },
                { label: "Listings", value: overview.counts.listings, onPress: () => router.push("/homes/listings") },
                { label: "Matches", value: overview.counts.matches, onPress: () => router.push("/homes/search-agent/matches") },
              ]}
            />
          </View>

          <View className="mt-8">
            <SectionHeader
              title="Saved searches"
              count={overview.searches.length}
              onPress={() => router.push("/homes/search-agent/searches")}
            />
            <View className="mt-2">
              {search ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => router.push("/homes/search-agent/searches")}
                  className="rounded-lg border border-border bg-surface p-5 active:opacity-90"
                >
                  <View className="flex-row items-center justify-between">
                    <Pill
                      label={formatHomesStatus(search.status)}
                      tone={search.status === "active" ? "success" : "neutral"}
                      icon={search.status === "active" ? "checkCircle" : undefined}
                    />
                    <Text variant="caption" tone="muted">
                      Updated {relativeTime(search.updatedAt)}
                    </Text>
                  </View>
                  <Text variant="cardTitle" className="mt-4">
                    {search.areaLabel ?? search.apartmentType ?? "Apartment search"}
                  </Text>
                  <View className="mt-3">
                    {search.maxRentMinorUnits ? (
                      <SummaryRow
                        first
                        label="Rent limit"
                        value={`${formatNairaMinorUnits(search.maxRentMinorUnits)} ${search.maxRentPeriod === "monthly" ? "monthly" : "annual"}`}
                      />
                    ) : (
                      <SummaryRow label="Budget" value="Not set" />
                    )}
                    {search.moveInStart ? (
                      <SummaryRow
                        label="Move-in"
                        value={`${formatDate(search.moveInStart)}${search.moveInEnd ? ` – ${formatDate(search.moveInEnd)}` : ""}`}
                      />
                    ) : null}
                  </View>
                </Pressable>
              ) : (
                <EmptyBlock
                  icon="search"
                  title="No searches yet"
                  message="Tell Neo what you need and review it before anything starts."
                  action={{ title: "Find an apartment", onPress: () => router.push("/homes/search-agent"), icon: "search" }}
                />
              )}
            </View>
          </View>

          <View className="mt-8">
            <SectionHeader
              title="Recent matches"
              onPress={() => router.push("/homes/search-agent/matches")}
            />
            <View className="mt-2">
              {match ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => router.push(`/homes/maps-details/apartment/${match.id}`)}
                  className="flex-row items-start gap-3.5 rounded-lg border border-border bg-surface p-4 active:opacity-90"
                >
                  <PhotoBlock size={88} />
                  <View className="min-w-0 flex-1">
                    <Text variant="cardTitle" className="tabular-nums">
                      {formatNairaMinorUnits(match.annualTotalMinorUnits)}
                    </Text>
                    <Text variant="caption" tone="muted" className="mt-1">
                      Annual rent
                    </Text>
                    <Text variant="caption" className="mt-2" numberOfLines={2}>
                      {match.role === "seeker" ? "Apartment for your search" : "A seeker for your listing"}
                    </Text>
                    {match.distanceKm ? (
                      <Text variant="caption" tone="muted">
                        {formatDistance(match.distanceKm, match.distanceEvidenceType)}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              ) : (
                <EmptyBlock
                  icon="sparkles"
                  title="No matches yet"
                  message="Matches appear when a published apartment fits a saved search."
                  action={{ title: "See your matches", onPress: () => router.push("/homes/search-agent/matches") }}
                />
              )}
            </View>
          </View>

          <View className="mt-8">
            <SectionHeader title="Your listings" onPress={() => router.push("/homes/listings")} />
            <View className="mt-2">
              {listing ? (
                <ListGroup>
                  <ListRow
                    first
                    title={`${listing.apartmentType ?? "Apartment"}${listing.areaLabel ? ` · ${listing.areaLabel}` : ""}`}
                    subtitle={listing.rentMinorUnits ? `${formatNairaMinorUnits(listing.rentMinorUnits)}${formatRentPeriod(listing.rentPeriod) ? ` ${formatRentPeriod(listing.rentPeriod)}` : ""}` : "Rent not set"}
                    trailing={
                      <Pill
                        label={formatHomesStatus(listing.status)}
                        tone={listing.status === "published" ? "success" : "neutral"}
                      />
                    }
                    onPress={() => router.push(`/homes/listings/${listing.id}`)}
                  />
                </ListGroup>
              ) : (
                <EmptyBlock
                  icon="home"
                  title="No listings yet"
                  message="List the apartment you are moving out of, or one you represent as an agent."
                  action={{ title: "List an apartment", onPress: () => router.push("/homes/listings"), icon: "plus" }}
                />
              )}
            </View>
          </View>
        </>
      )}
    </ScrollView>
  );
}

function SummaryRow({ label, value, first }: { label: string; value: string; first?: boolean }) {
  return (
    <View className={`flex-row items-start justify-between gap-4 py-3 ${first ? "" : "border-t border-border"}`}>
      <Text variant="caption" tone="muted" className="max-w-[48%]">
        {label}
      </Text>
      <Text variant="body" className="flex-1 text-right font-jakarta-medium tabular-nums">
        {value}
      </Text>
    </View>
  );
}

function PhotoBlock({ size }: { size: number }) {
  return (
    <View
      className="items-center justify-center rounded-xl bg-surface-muted"
      style={{ width: size, height: size }}
    >
      <Icon name="home" size={size > 48 ? 26 : 20} tone="subtle" />
    </View>
  );
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function relativeTime(value: string): string {
  const then = Date.parse(value);
  if (!Number.isFinite(then)) return "recently";
  const minutes = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}
