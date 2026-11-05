import { useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";

import { Icon, Skeleton, Text } from "@/components/ui";
import { staffApi } from "@/features/homes/staff-operations/api";
import type { StaffMetricDefinition } from "@/features/homes/staff-operations/types";
import {
  CenteredEmpty,
  dateLabel,
  ErrorBanner,
  Field,
  FlowButton,
  FlowSheet,
  metricValue,
  PageHeading,
  StaffGate,
  StatGrid,
  TextLink,
  useStaffBack,
  useStaffResource,
} from "@/features/homes/trust-flow";

const FALLBACK_METRICS: StaffMetricDefinition[] = (
  [
    "Listings published",
    "Matches",
    "Interests",
    "Introductions",
    "Passes sold",
    "Alerts delivered",
  ] as const
).map((label, index) => ({
  key: `fallback-${index}`,
  label,
  value: null,
  unit: "count" as const,
  formula: "",
  sourceTable: "",
}));

/** The recorded performance numbers, never estimated. */
export default function StaffPerformanceScreen() {
  const back = useStaffBack();
  const [range, setRange] = useState<{ from?: string; to?: string }>({});
  const [rangeOpen, setRangeOpen] = useState(false);
  const [fromDraft, setFromDraft] = useState("");
  const [toDraft, setToDraft] = useState("");
  const [tableOpen, setTableOpen] = useState(false);

  const key = `staff-performance:${range.from ?? ""}:${range.to ?? ""}`;
  const { data, loading, refreshing, error, refreshError, refresh, retry } = useStaffResource(key, () =>
    staffApi.dashboard({
      ...(range.from ? { from: `${range.from}T00:00:00.000Z` } : {}),
      ...(range.to ? { to: `${range.to}T23:59:59.999Z` } : {}),
    }),
  );

  const metrics = data?.definitions.length ? data.definitions : FALLBACK_METRICS;
  const empty = metrics.every((metric) => metric.value === null || metric.value === 0);
  const rangeLabel = range.from || range.to ? `${dateLabel(range.from)} – ${dateLabel(range.to)}` : "All recorded dates";

  const applyRange = () => {
    setRange({
      ...(fromDraft.trim() ? { from: fromDraft.trim() } : {}),
      ...(toDraft.trim() ? { to: toDraft.trim() } : {}),
    });
    setRangeOpen(false);
  };

  return (
    <StaffGate>
    <ScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="never"
      contentContainerClassName="pb-10"
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
    >
      <PageHeading staff title="Performance" onBack={back} />

      {error ? (
        <View className="mt-3 px-5">
          <ErrorBanner onRetry={retry} />
        </View>
      ) : null}
      {refreshError ? (
        <View className="mt-3 px-5">
          <ErrorBanner onRetry={() => void refresh()} />
        </View>
      ) : null}

      <View className="mt-4 px-5">
        <Text variant="label" className="mb-2 font-jakarta-medium">
          Date range
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Choose a date range"
          onPress={() => {
            setFromDraft(range.from ?? "");
            setToDraft(range.to ?? "");
            setRangeOpen(true);
          }}
          className="min-h-14 flex-row items-center gap-3 rounded-md border border-border bg-surface px-4 active:opacity-70"
        >
          <Icon name="calendar" size={22} tone="muted" />
          <Text variant="body" className="flex-1">
            {rangeLabel}
          </Text>
          <Icon name="chevronDown" size={20} tone="muted" />
        </Pressable>
      </View>

      <View className="mt-5 px-5">
        {loading ? (
          <View className="gap-3">
            <Skeleton className="h-36 w-full rounded-lg" />
            <Skeleton className="h-48 w-full rounded-lg" />
          </View>
        ) : (
          <>
            <StatGrid items={metrics.map((metric) => ({ label: metric.label, value: metricValue(metric) }))} />

            {empty ? (
              <CenteredEmpty className="mt-10" icon="searchOff" title="No data for this date range" />
            ) : (
              <View className="mt-5 rounded-lg border border-border bg-surface p-4">
                <View className="flex-row items-center justify-between gap-3">
                  <Text variant="subtitle" className="font-jakarta-semibold">
                    Listings published per day
                  </Text>
                  <TextLink label="View as table" onPress={() => setTableOpen(true)} />
                </View>
                <View className="mt-4 items-center justify-center rounded-md border border-dashed border-lavender bg-lavender-soft px-4 py-10">
                  <Text variant="caption" tone="muted" className="text-center">
                    [Series: recorded daily values]
                  </Text>
                </View>
                <View className="mt-3 flex-row justify-between">
                  <Text variant="footnote" tone="muted">
                    {range.from ? dateLabel(range.from) : "All dates"}
                  </Text>
                  <Text variant="footnote" tone="muted">
                    {range.to ? dateLabel(range.to) : "Now"}
                  </Text>
                </View>
              </View>
            )}

            <View className="mt-4 flex-row items-center gap-2">
              <Icon name="help" size={16} tone="muted" />
              <Text variant="footnote" tone="muted">
                Numbers are recorded, not estimated.
              </Text>
            </View>
          </>
        )}
      </View>

      <FlowSheet visible={rangeOpen} title="Date range" onClose={() => setRangeOpen(false)}>
        <View className="mt-4 gap-4">
          <Field label="Start date (YYYY-MM-DD)" value={fromDraft} onChangeText={setFromDraft} placeholder="2026-10-01" autoCapitalize="none" />
          <Field label="End date (YYYY-MM-DD)" value={toDraft} onChangeText={setToDraft} placeholder="2026-10-31" autoCapitalize="none" />
        </View>
        <View className="mb-2 mt-5 gap-3">
          <FlowButton title="Apply date range" onPress={applyRange} />
          <FlowButton
            title="Reset"
            variant="secondary"
            onPress={() => {
              setRange({});
              setRangeOpen(false);
            }}
          />
        </View>
      </FlowSheet>

      <FlowSheet visible={tableOpen} title="Recorded metrics" onClose={() => setTableOpen(false)}>
        <View className="mt-4 gap-3">
          {(data?.definitions ?? []).map((metric) => (
            <View key={metric.key} className="rounded-lg border border-border p-3">
              <View className="flex-row items-center justify-between gap-3">
                <Text variant="label" className="flex-1 font-jakarta-semibold">
                  {metric.label}
                </Text>
                <Text variant="stat">{metric.value === null ? "—" : metricValue(metric)}</Text>
              </View>
              {metric.formula ? (
                <Text variant="footnote" tone="muted" className="mt-1">
                  {metric.formula}
                </Text>
              ) : null}
              {metric.sourceTable ? (
                <Text variant="footnote" tone="muted" className="mt-0.5">
                  {`Source: ${metric.sourceTable}`}
                </Text>
              ) : null}
            </View>
          ))}
          {!data?.definitions.length ? (
            <Text variant="caption" tone="muted">
              Metric definitions are not available.
            </Text>
          ) : null}
          <FlowButton title="Close" variant="secondary" onPress={() => setTableOpen(false)} />
        </View>
      </FlowSheet>
    </ScrollView>
    </StaffGate>
  );
}
