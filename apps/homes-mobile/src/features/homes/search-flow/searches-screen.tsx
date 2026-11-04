import { RefreshControl, ScrollView, View } from "react-native";

import { EmptyBlock, Pill } from "@/components/homes/handoff";
import { Button, Icon, Skeleton, Text } from "@/components/ui";

import type { SearchGroup } from "./cards";
import {
  formatDateRange,
  formatRelativeTime,
  searchBudgetRows,
  titleCase,
} from "./format";
import {
  BottomBar,
  Card,
  CountLine,
  DangerButton,
  NavBack,
  Notice,
  PageHeading,
  Sheet,
  TextAction,
} from "./ui";

const STATUS: Record<
  string,
  { label: string; tone: "success" | "neutral" | "danger"; icon: "success" | "clock" | "warning" | "fileText" | "pencil" }
> = {
  active: { label: "Active", tone: "success", icon: "success" },
  paused: { label: "Paused", tone: "neutral", icon: "clock" },
  draft: { label: "Draft", tone: "neutral", icon: "pencil" },
  completed: { label: "Completed", tone: "success", icon: "success" },
  expired: { label: "Expired", tone: "danger", icon: "warning" },
  deleted: { label: "Deleted", tone: "danger", icon: "warning" },
};

const ACTION_ICON = {
  pause_search: "pause",
  resume_search: "check",
  complete_search: "home",
} as const;

const ACTION_LABEL: Record<string, string> = {
  pause_search: "Pause",
  resume_search: "Activate search",
  complete_search: "I found somewhere",
};

function statusOf(group: SearchGroup) {
  return STATUS[group.status?.status ?? "draft"] ?? STATUS.draft!;
}

function titleOf(group: SearchGroup): string {
  const type = group.criteria.apartmentType ?? "Apartment";
  const area = group.criteria.areaLabel ?? "Area not set";
  return `${type} · ${area}`;
}

function moveInOf(group: SearchGroup): string {
  return formatDateRange(group.criteria.moveInStart, group.criteria.moveInEnd) ?? "Not set";
}

function DeleteRow({ onPress }: { onPress: () => void }) {
  return <TextAction title="Delete" tone="danger" onPress={onPress} icon="trash" className="items-center" />;
}

function SearchCard({
  group,
  onAction,
  onOpen,
}: {
  group: SearchGroup;
  onAction: (group: SearchGroup, action: string) => void;
  onOpen: (group: SearchGroup) => void;
}) {
  const status = statusOf(group);
  const allowed = group.status?.allowedActions ?? [];
  const actionButtons = allowed.filter(
    (action) => action !== "delete_search" && action !== "activate_search" && action !== "delete_search",
  );

  return (
    <Card className="gap-4">
      <View className="flex-row items-center justify-between gap-3">
        <Pill label={status.label} tone={status.tone} icon={status.icon} />
        <Text variant="caption" tone="muted">
          Updated {formatRelativeTime(group.status?.updatedAt)}
        </Text>
      </View>

      <Text variant="cardTitle">{titleOf(group)}</Text>

      <View>
        {searchBudgetRows(group.budget).map(row => <View key={row.label} className="flex-row items-start justify-between gap-4 py-3">
          <Text variant="caption" tone="muted" className="w-2/5 shrink-0">{row.label}</Text>
          <Text variant="body" className="flex-1 text-right font-jakarta-medium tabular-nums">
            {row.value}
          </Text>
        </View>)}
        <View className="mt-0 flex-row items-start justify-between gap-4 border-t border-border py-3">
          <Text variant="caption" tone="muted" className="w-1/3 shrink-0">Move-in</Text>
          <Text variant="label" numberOfLines={1} className="flex-1 text-right font-jakarta-medium tabular-nums">
            {moveInOf(group)}
          </Text>
        </View>
      </View>

      {actionButtons.length > 0 ? (
        <View className="flex-row flex-wrap gap-2">
          {actionButtons.map((action) => (
            <Button
              key={action}
              title={ACTION_LABEL[action] ?? titleCase(action)}
              variant="secondary"
              size="sm"
              icon={
                ACTION_ICON[action as keyof typeof ACTION_ICON] ? (
                  <Icon name={ACTION_ICON[action as keyof typeof ACTION_ICON]} size={18} tone="ink" />
                ) : undefined
              }
              onPress={() => (action === "activate_search" ? onOpen(group) : onAction(group, action))}
            />
          ))}
        </View>
      ) : null}

      {allowed.includes("delete_search") ? (
        <View className="items-center">
          <DeleteRow onPress={() => onAction(group, "delete_search")} />
        </View>
      ) : null}
    </Card>
  );
}

function DraftCard({ group, onOpen }: { group: SearchGroup; onOpen: (group: SearchGroup) => void }) {
  return (
    <Card className="gap-4">
      <View className="flex-row items-center gap-3">
        <View className="size-9 items-center justify-center rounded-md bg-surface-muted">
          <Icon name="fileText" size={18} tone="ink" />
        </View>
        <View className="min-w-0 flex-1 gap-2">
          <Pill label="Draft" tone="neutral" icon="fileText" />
          <Text variant="label" className="font-jakarta-semibold">
            Continue this search
          </Text>
        </View>
      </View>
      <Button title="Open search" variant="secondary" size="sm" onPress={() => onOpen(group)} />
    </Card>
  );
}

export function SearchesScreen({
  groups,
  loading,
  error,
  notice,
  refreshing,
  deleting,
  deleteBusy,
  onRefresh,
  onRetry,
  onDismissError,
  onDismissNotice,
  onBack,
  onStartAnother,
  onOpenSearch,
  onAction,
  onConfirmDelete,
  onCancelDelete,
}: {
  groups: SearchGroup[];
  loading: boolean;
  error?: string;
  notice?: string;
  refreshing: boolean;
  deleting?: { title: string; budgetRows: { label: string; value: string }[] } | null;
  deleteBusy: boolean;
  onRefresh: () => void;
  onRetry: () => void;
  onDismissError: () => void;
  onDismissNotice: () => void;
  onBack: () => void;
  onStartAnother: () => void;
  onOpenSearch: (group: SearchGroup) => void;
  onAction: (group: SearchGroup, action: string) => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
}) {
  const activeCount = groups.filter((group) => group.status?.status === "active").length;
  const orderedGroups = [...groups].sort((a, b) => {
    const rank = (group: SearchGroup) => (group.status?.status === "active" ? 0 : group.status?.status === "draft" ? 1 : 2);
    return rank(a) - rank(b);
  });
  const empty = !loading && groups.length === 0 && !error;
  const showFooter = groups.length > 0 || (!!error && !loading);

  return (
    <View className="flex-1 bg-surface">
      <ScrollView
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pb-10"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        <View className="flex-row">
          <NavBack onPress={onBack} />
        </View>

        <PageHeading title="My searches" className="-mt-2" />

        {groups.length > 0 ? <CountLine>{`${groups.length} search${groups.length === 1 ? "" : "es"} · ${activeCount} active`}</CountLine> : null}

        {error ? <Notice tone="danger" message={error} action={groups.length === 0 ? { label: "Try again", onPress: onRetry } : undefined} onDismiss={onDismissError} /> : null}
        {notice ? <Notice tone="success" message={notice} onDismiss={onDismissNotice} /> : null}

        {loading && groups.length === 0 ? (
          <View className="gap-3">
            {[0, 1].map((index) => (
              <View key={index} className="gap-4 rounded-lg border border-border bg-surface p-5">
                <View className="flex-row items-center gap-3">
                  <Skeleton className="size-9 rounded-md" />
                  <View className="flex-1 gap-2">
                    <Skeleton className="h-4 w-3/4 rounded-sm" />
                    <Skeleton className="h-3 w-2/5 rounded-sm" />
                  </View>
                </View>
                <Skeleton className="h-3.5 w-full rounded-sm" />
                <Skeleton className="h-11 w-full rounded-full" />
              </View>
            ))}
          </View>
        ) : empty ? (
          <View className="mt-16">
            <EmptyBlock
              icon="searchOff"
              title="No searches yet"
              message="Start a search and it will be saved here, even if you stop halfway."
              action={{ title: "Find an apartment", onPress: onStartAnother }}
            />
          </View>
        ) : (
          <View className="gap-3">
            {orderedGroups.map((group) =>
              group.status?.status === "draft" ? (
                <DraftCard key={group.searchId} group={group} onOpen={onOpenSearch} />
              ) : (
                <SearchCard key={group.searchId} group={group} onAction={onAction} onOpen={onOpenSearch} />
              ),
            )}
          </View>
        )}
      </ScrollView>

      {showFooter ? (
        <BottomBar>
          <Button
            title="Start another search"
            variant={deleting ? "secondary" : "primary"}
            icon={<Icon name="plus" size={20} tone="ink" />}
            onPress={onStartAnother}
          />
        </BottomBar>
      ) : null}

      {deleting ? (
        <Sheet onScrimPress={onCancelDelete}>
          <Text variant="title" accessibilityRole="header">Delete a search</Text>
          <Text tone="muted" className="mt-2">
            Pausing or deleting a search stops its alerts.
          </Text>
          <Card variant="muted" className="mt-4">
            <Text variant="label" className="font-jakarta-semibold">{deleting.title}</Text>
            {deleting.budgetRows.map(row => <Text key={row.label} variant="caption" tone="muted" className="mt-1 tabular-nums">{row.label}: {row.value}</Text>)}
          </Card>
          <View className="mt-6 gap-3">
            <DangerButton title="Delete" loading={deleteBusy} onPress={onConfirmDelete} />
            <Button title="Not now" variant="secondary" onPress={onCancelDelete} />
          </View>
        </Sheet>
      ) : null}
    </View>
  );
}
