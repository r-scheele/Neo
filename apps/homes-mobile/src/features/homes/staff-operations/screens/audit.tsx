import { useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";

import { EmptyBlock, ListGroup, Pill } from "@/components/homes/handoff";
import { Icon, Skeleton, Text } from "@/components/ui";
import { staffApi } from "@/features/homes/staff-operations/api";
import type { StaffActivityEntry } from "@/features/homes/staff-operations/types";
import {
  activityOutcome,
  activityTitle,
  dateTimeLabel,
  ErrorBanner,
  Field,
  FlowButton,
  FlowSheet,
  PageHeading,
  SelectChip,
  StaffGate,
  StaffRow,
  SummaryRows,
  useStaffBack,
  useStaffResource,
  words,
} from "@/features/homes/trust-flow";

const CATEGORIES = ["listing", "search", "connection", "access", "journey", "confirmation", "staff"];

/** The recorded activity history, newest first, 25 rows per page. */
export default function StaffAuditScreen() {
  const back = useStaffBack();
  const [page, setPage] = useState(0);
  const [category, setCategory] = useState<string | undefined>(undefined);
  const [subjectId, setSubjectId] = useState<string | undefined>(undefined);
  const [categoryDraft, setCategoryDraft] = useState<string | undefined>(undefined);
  const [subjectDraft, setSubjectDraft] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [detail, setDetail] = useState<StaffActivityEntry | null>(null);

  const key = `staff-audit:${page}:${category ?? "all"}:${subjectId ?? "all"}`;
  const { data, loading, refreshing, error, refreshError, refresh, retry } = useStaffResource(key, () =>
    staffApi.activity({
      limit: 25,
      offset: page * 25,
      ...(category ? { category } : {}),
      ...(subjectId ? { subjectId } : {}),
    }),
  );

  const entries = data?.entries ?? [];

  const applyFilters = () => {
    setCategory(categoryDraft);
    setSubjectId(subjectDraft.trim() || undefined);
    setPage(0);
    setFilterOpen(false);
  };

  return (
    <StaffGate>
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="pb-10"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      >
        <PageHeading staff title="Activity history" onBack={back} />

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

        <View className="mt-3 flex-row gap-1.5 px-5">
          <FilterChip label="Actor" active={category === "staff"} onPress={() => { setCategoryDraft(category); setSubjectDraft(subjectId ?? ""); setFilterOpen(true); }} />
          <FilterChip label="Subject" active={!!subjectId} onPress={() => { setCategoryDraft(category); setSubjectDraft(subjectId ?? ""); setFilterOpen(true); }} />
          <FilterChip label="Action" active={!!category && category !== "staff"} onPress={() => { setCategoryDraft(category); setSubjectDraft(subjectId ?? ""); setFilterOpen(true); }} />
          <FilterChip label="Date" active={false} onPress={() => { setCategoryDraft(category); setSubjectDraft(subjectId ?? ""); setFilterOpen(true); }} />
        </View>

        <View className="mt-3 px-5">
          {loading ? (
            <View className="gap-2">
              {[0, 1, 2, 3].map((index) => (
                <Skeleton key={index} className="h-16 w-full rounded-md" />
              ))}
            </View>
          ) : entries.length === 0 ? (
            <EmptyBlock className="mt-16" icon="clock" title="No activity for these filters" message="Recorded listing, search, connection, access and staff events appear here." />
          ) : (
            <ListGroup>
              {entries.map((entry, index) => {
                const outcome = activityOutcome(entry.metadata);
                return (
                  <StaffRow
                    key={`${entry.category}:${entry.id}`}
                    first={index === 0}
                    title={activityTitle(entry.eventType, entry.subjectType)}
                    subtitle={`${dateTimeLabel(entry.createdAt)} · ${entry.category === "staff" ? "Staff" : "Member"}`}
                    trailing={<Pill label={outcome.label} tone={outcome.tone} icon={outcome.tone === "success" ? "checkCircle" : "warning"} />}
                    onPress={() => setDetail(entry)}
                  />
                );
              })}
            </ListGroup>
          )}
        </View>

        {!loading && entries.length > 0 ? (
          <View className="mt-3 flex-row items-center justify-between px-5">
            <Text variant="footnote" tone="muted">
              {`25 rows per page · Page ${page + 1}`}
            </Text>
            <View className="flex-row gap-2">
              <PageArrow icon="chevronLeft" label="Previous page" disabled={page === 0} onPress={() => setPage((value) => Math.max(0, value - 1))} />
              <PageArrow icon="chevronRight" label="Next page" disabled={entries.length < 25} onPress={() => setPage((value) => value + 1)} />
            </View>
          </View>
        ) : null}
      </ScrollView>

      <FlowSheet
        visible={!!detail}
        title={detail ? activityTitle(detail.eventType, detail.subjectType) : undefined}
        onClose={() => setDetail(null)}
      >
        {detail ? (
          <>
            <View className="mt-4">
              <SummaryRows
                rows={[
                  { label: "Time", value: dateTimeLabel(detail.createdAt) },
                  { label: "Actor", value: detail.category === "staff" ? "Staff" : "Member" },
                  { label: "Action", value: words(detail.eventType) },
                  { label: "Subject", value: detail.subjectId },
                  { label: "Outcome", value: activityOutcome(detail.metadata).label },
                  ...(typeof detail.metadata.reason === "string" ? [{ label: "Reason", value: detail.metadata.reason }] : []),
                ]}
              />
            </View>
            <View className="mt-4 flex-row items-start gap-2">
              <Icon name="lock" size={16} tone="muted" />
              <Text variant="footnote" tone="muted" className="flex-1">
                Roles only. No personal details are stored in this view.
              </Text>
            </View>
            <View className="mb-2 mt-4">
              <FlowButton title="Close" variant="secondary" onPress={() => setDetail(null)} />
            </View>
          </>
        ) : null}
      </FlowSheet>

      <FlowSheet visible={filterOpen} title="Filter activity" onClose={() => setFilterOpen(false)}>
        <View className="mt-4 flex-row flex-wrap gap-2">
          <SelectChip label="All" selected={!categoryDraft} onPress={() => setCategoryDraft(undefined)} />
          {CATEGORIES.map((item) => (
            <SelectChip key={item} label={words(item)} selected={categoryDraft === item} onPress={() => setCategoryDraft(item)} />
          ))}
        </View>
        <View className="mt-4">
          <Field label="Subject ID" value={subjectDraft} onChangeText={setSubjectDraft} placeholder="Optional subject reference" autoCapitalize="none" />
        </View>
        <View className="mb-2 mt-4 gap-3">
          <FlowButton title="Apply filters" onPress={applyFilters} />
          <FlowButton
            title="Reset"
            variant="secondary"
            onPress={() => {
              setCategory(undefined);
              setSubjectId(undefined);
              setPage(0);
              setFilterOpen(false);
            }}
          />
        </View>
      </FlowSheet>
    </StaffGate>
  );
}

function FilterChip({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={onPress}
      className={`h-11 flex-1 flex-row items-center justify-center gap-1.5 rounded-sm border px-1 ${active ? "border-ink bg-lavender-soft" : "border-border bg-surface"}`}
    >
      <Icon name="chevronDown" size={16} tone="ink" />
      <Text variant="label">{label}</Text>
    </Pressable>
  );
}

function PageArrow({ icon, label, disabled, onPress }: { icon: "chevronLeft" | "chevronRight"; label: string; disabled: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      className={`size-10 items-center justify-center rounded-full border border-border bg-surface ${disabled ? "opacity-40" : "active:opacity-70"}`}
    >
      <Icon name={icon} size={18} />
    </Pressable>
  );
}
