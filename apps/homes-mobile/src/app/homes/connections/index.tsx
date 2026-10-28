import { useRouter } from "expo-router";
import { useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";

import { EmptyBlock, ListGroup, PhotoSlot, Pill } from "@/components/homes/handoff";
import { LoadError } from "@/components/load-error";
import { Alert, Icon, SegmentedControl, Skeleton, Text } from "@/components/ui";
import { cn } from "@/lib/cn";
import { needsSignIn, useConnectionsOverview } from "@/features/homes/connections";


type Tab = "requests" | "people" | "connections";

export default function HomesConnectionsScreen() {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("requests");
  const { overview, loading, error, retry, refresh, refreshing, refreshError, clearRefreshError } = useConnectionsOverview();

  const open = (route: string) => router.push(route as never);

  return (
    <View className="flex-1 bg-surface">
      <ScrollView
        contentContainerClassName="px-5 pt-16 pb-28"
        contentInsetAdjustmentBehavior="automatic"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      >
        <View className="mt-6">
          <SegmentedControl<Tab>
            options={[
              { value: "requests", label: "My requests" },
              { value: "people", label: "Interested people" },
              { value: "connections", label: "Connections" },
            ]}
            value={tab}
            onChange={setTab}
          />
        </View>

        {refreshError && (
          <View className="mt-4">
            <Alert message={refreshError.message} tone="danger" onDismiss={clearRefreshError} />
          </View>
        )}

        {loading ? (
          <View className="mt-6 gap-3">
            <Skeleton className="h-28 rounded-lg" />
            <Skeleton className="h-28 rounded-lg" />
          </View>
        ) : error ? (
          needsSignIn(error) ? (
            <EmptyBlock
              className="mt-16"
              icon="lock"
              title="Sign in to use Homes"
              message="Homes uses the WhatsApp number you signed in with. Sign in to see your requests and connections."
              action={{ title: "Go to the home screen", onPress: () => router.replace("/home") }}
            />
          ) : (
            <LoadError error={error} subject="your Homes requests" onRetry={retry} className="mt-16" />
          )
        ) : (
          <View className="mt-6">
            {tab === "requests" &&
              (overview?.requests.length ? (
                <ListGroup>
                  {overview.requests.map((request, index) => (
                    <ConnectionRow
                      key={request.interestId}
                      first={index === 0}
                      title={listingTitle(request.listing)}
                      meta={`Updated ${relativeTime(request.updatedAt)}`}
                      status={request.status}
                      onPress={() => open(`/homes/connections/interest/${request.matchId}`)}
                    />
                  ))}
                </ListGroup>
              ) : (
                <EmptyBlock
                  className="mt-16"
                  icon="chat"
                  title="No requests yet"
                  message="When you send interest in an apartment, you can follow it here."
                  action={{ title: "Find an apartment", onPress: () => router.replace("/search") }}
                />
              ))}

            {tab === "people" &&
              (overview?.people.length ? (
                <ListGroup>
                  {overview.people.map((person, index) => (
                    <ConnectionRow
                      key={person.interestId}
                      first={index === 0}
                      title={person.seeker.label}
                      meta={listingTitle(person.listing)}
                      status={person.status}
                      onPress={() => open(`/homes/connections/request/${person.interestId}`)}
                    />
                  ))}
                </ListGroup>
              ) : (
                <EmptyBlock
                  className="mt-16"
                  icon="person"
                  title="No one is interested yet"
                  message="When someone asks about one of your listings, you review the request here and decide about contact details."
                />
              ))}

            {tab === "connections" &&
              (overview?.connections.length ? (
                <ListGroup>
                  {overview.connections.map((connection, index) => (
                    <ConnectionRow
                      key={connection.introductionId}
                      first={index === 0}
                      title={connection.otherParty?.name ?? "Connection"}
                      meta={`Introduced ${formatDate(connection.introducedAt)}`}
                      status="introduced"
                      onPress={() => open(`/homes/connections/request/${connection.interestId}`)}
                    />
                  ))}
                </ListGroup>
              ) : (
                <EmptyBlock
                  className="mt-16"
                  icon="chat"
                  title="No connections yet"
                  message="A connection appears here after you and the other person both agree to share contact details."
                />
              ))}

            {tab !== "requests" && overview ? (
              <Text variant="footnote" tone="muted" className="mt-4">
                Contact details stay hidden until both people agree.
              </Text>
            ) : null}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

function listingTitle(listing: { apartmentType: string | null; areaLabel: string | null }): string {
  const type = listing.apartmentType ?? "Apartment";
  return listing.areaLabel ? `${type} · ${listing.areaLabel}` : type;
}

function statusTone(status: string): "success" | "danger" | "info" | "neutral" {
  if (status === "introduced") return "success";
  if (status === "declined") return "danger";
  if (status === "awaiting_approval" || status === "awaiting_confirmation") return "info";
  return "neutral";
}

function relativeTime(value: string): string {
  const then = Date.parse(value);
  if (!Number.isFinite(then)) return "recently";
  const hours = Math.round((Date.now() - then) / 3_600_000);
  if (hours < 1) return "just now";
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function ConnectionRow({
  title,
  meta,
  status,
  onPress,
  first,
}: {
  title: string;
  meta: string;
  status: string;
  onPress: () => void;
  first?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      className={cn("flex-row items-center gap-3.5 px-4 py-3 active:bg-surface-muted", !first && "border-t border-border")}
    >
      <PhotoSlot width={48} height={48} />
      <View className="min-w-0 flex-1">
        <Text variant="body" className="font-jakarta-medium" numberOfLines={2}>
          {title}
        </Text>
        <Text variant="caption" tone="muted" className="mt-0.5">
          {meta}
        </Text>
        <Pill className="mt-2" label={statusLabel(status)} tone={statusTone(status)} icon={status === "awaiting_approval" || status === "awaiting_confirmation" ? "clock" : status === "introduced" ? "checkCircle" : undefined} />
      </View>
      <Icon name="chevronRight" size={20} tone="subtle" />
    </Pressable>
  );
}

function statusLabel(status: string): string {
  const words = status.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
