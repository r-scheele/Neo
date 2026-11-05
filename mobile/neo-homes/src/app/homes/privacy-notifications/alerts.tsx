import { useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { RefreshControl, ScrollView, View } from "react-native";

import { HandoffSwitch, Pill } from "@/components/homes/handoff";
import { Skeleton, Text } from "@/components/ui";
import { useHomesAlertConsents } from "@/features/homes/privacy-notifications/hooks";
import type { HomesAlertConsent } from "@/features/homes/privacy-notifications/types";
import {
  Card,
  Divider,
  EmptyPanel,
  Notice,
  ScreenHeader,
  Segments,
} from "@/features/homes/privacy-flow/ui";
import { formatRelativeTime, formatRentLimit } from "@/features/homes/search-flow/format";

const SEARCH_STATUS: Record<string, { label: string; tone: "success" | "neutral" | "danger" | "info" }> = {
  active: { label: "Active", tone: "success" },
  paused: { label: "Paused", tone: "neutral" },
  draft: { label: "Draft", tone: "neutral" },
  completed: { label: "Completed", tone: "success" },
  expired: { label: "Expired", tone: "danger" },
};

function statusOf(search: HomesAlertConsent) {
  return SEARCH_STATUS[search.status] ?? { label: search.status, tone: "neutral" as const };
}

function AlertsCard({
  search,
  allowedPreferences,
  saving,
  onConsent,
  onPreference,
}: {
  search: HomesAlertConsent;
  allowedPreferences: string[];
  saving: boolean;
  onConsent: (consent: boolean) => void;
  onPreference: (preference: string) => void;
}) {
  const status = statusOf(search);
  const active = search.status === "active";
  const preference = search.notificationPreference ?? "standard";
  const preferences = [...(allowedPreferences.length ? allowedPreferences : ["standard", "instant"])].sort((a, b) => (a === "standard" ? -1 : b === "standard" ? 1 : 0));

  return (
    <Card className="mx-5 p-5">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Pill
          label={status.label}
          tone={status.tone}
          icon={status.tone === "success" ? "success" : "clock"}
          variant={active ? "outlineCheck" : "default"}
        />
        {preference === "instant" && search.notificationConsent ? (
          <Pill label="24-hour instant alerts" tone="promo" icon="bell" />
        ) : null}
      </View>

      <View className="mt-4 gap-1">
        <Text variant="cardTitle">
          {search.apartmentType ?? "Your search"} · {search.areaLabel ?? "Area not set"}
        </Text>
        <Text variant="caption" tone="muted">
          {search.maxRentMinorUnits
            ? `Rent limit ${formatRentLimit(search.maxRentMinorUnits, search.maxRentPeriod)}`
            : search.status === "active"
              ? `Alerts for this search · updated ${formatRelativeTime(search.updatedAt)}`
              : `Search ${search.status}`}
        </Text>
      </View>

      <View className="mt-4">
        <Divider />
      </View>

      <View className="mt-3 flex-row items-center justify-between gap-4">
        <Text variant="label" className="font-jakarta-medium">
          Match alerts
        </Text>
        <HandoffSwitch
          value={search.notificationConsent}
          disabled={saving}
          onValueChange={onConsent}
          accessibilityLabel={`Alerts for ${search.areaLabel ?? "this search"}`}
        />
      </View>

      <View className="mt-3">
        <Segments
          options={preferences.map((value) => ({
          value,
          label: value === "instant" ? "Instant" : "Standard",
        }))}
        value={preference}
          onChange={(value) => onPreference(value)}
          disabled={!search.notificationConsent || saving}
        />
      </View>

      {search.notificationConsent && preference === "instant" ? (
        <Text variant="caption" tone="muted">
          Match alerts arrive without the standard 30-minute wait.
        </Text>
      ) : null}
    </Card>
  );
}

/** Match alerts are agreed to per search. */
export default function HomesMatchAlertsScreen() {
  const router = useRouter();
  const consents = useHomesAlertConsents();
  const searches = (consents.data?.searches ?? []).filter((search) => search.status !== "draft");
  const back = () => (router.canGoBack() ? router.back() : router.replace("/homes/privacy-notifications"));

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-4 pb-10"
        refreshControl={<RefreshControl refreshing={consents.refreshing} onRefresh={() => void consents.refresh()} />}
      >
        <ScreenHeader
          onBack={back}
          title="Match alerts"
          description="Each search is agreed to on its own. Pausing or deleting a search stops its alerts."
        />

        {consents.actionError ? <Notice tone="danger" message={consents.actionError} /> : null}

        {consents.loading ? (
          <View className="gap-3">
            {[0, 1].map((index) => (
              <Card key={index} className={`mx-5 gap-3 ${index === 0 ? "mt-2" : ""}`}>
                <Skeleton className="h-6 w-24 rounded-sm" />
                <Skeleton className="h-5 w-3/4 rounded-sm" />
                <Skeleton className="h-px w-full" />
                <Skeleton className="h-11 w-full rounded-sm" />
                <Skeleton className="h-11 w-full rounded-md" />
              </Card>
            ))}
          </View>
        ) : consents.error ? (
          <View className="mt-4">
            <Notice
              tone="danger"
              message="Neo is not reachable right now. Please try again."
              action={{ label: "Try again", onPress: () => void consents.refresh() }}
            />
          </View>
        ) : searches.length === 0 ? (
          <View className="mt-8">
            <EmptyPanel
              icon="searchOff"
              title="No searches yet"
              message="Your Neo account is ready. Start a search to see it here."
              action={{ title: "Find an apartment", onPress: () => router.push("/homes/search-agent/create" as never) }}
            />
          </View>
        ) : (
          <View className="gap-3">
            {searches.map((search) => (
              <AlertsCard
                key={search.searchId}
                search={search}
                allowedPreferences={consents.data?.allowedPreferences ?? []}
                saving={consents.savingSearchId === search.searchId}
                onConsent={(consent) => void consents.setConsent(search.searchId, consent, preferenceOf(search))}
                onPreference={(preference) => void consents.setConsent(search.searchId, true, preference)}
              />
            ))}
          </View>
        )}
      </ScrollView>
    </View>
  );
}

function preferenceOf(search: HomesAlertConsent): string | undefined {
  return search.notificationPreference ?? undefined;
}
