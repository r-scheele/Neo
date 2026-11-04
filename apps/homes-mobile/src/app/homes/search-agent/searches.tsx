import { StatusBar } from "expo-status-bar";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";

import { searchAgentApi } from "@/features/homes/search-agent/api";
import { useSearchAgent } from "@/features/homes/search-agent/use-search-agent";
import { groupSearchCards, type SearchGroup } from "@/features/homes/search-flow/cards";
import { formatRentLimit } from "@/features/homes/search-flow/format";
import { SearchesScreen } from "@/features/homes/search-flow/searches-screen";

function messageOf(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "Neo could not finish that just now. Please try again.";
}

/**
 * My searches: one card per saved search with its state and safe next actions,
 * plus the draft prompt and the destructive delete confirmation.
 */
export default function MySearchesScreen() {
  const router = useRouter();
  const agent = useSearchAgent({ onNavigate: (route) => router.push(route as never) });
  const [deleting, setDeleting] = useState<{ group: SearchGroup; confirmationId: string } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const load = agent.loadSearches;
  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const groups = useMemo(() => groupSearchCards(agent.screen?.cards ?? []), [agent.screen]);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/search-agent");
  };

  const openSearch = (group: SearchGroup) => {
    router.push({ pathname: "/homes/search-agent/create", params: { searchId: group.searchId } } as never);
  };

  const startAnother = async () => {
    setActionError(undefined);
    await agent.createDraft();
    router.push("/homes/search-agent/create" as never);
  };

  const stageConfirmation = async (group: SearchGroup, action: string) => {
    if (!group.status) throw new Error("This search has no controls yet.");
    const staged = await searchAgentApi.stageAction(group.searchId, group.status.version, action);
    const reviewCard = staged?.cards.find((card) => card.type === "search_review_confirm_card");
    const confirmationId = (reviewCard?.data as { confirmationId?: string } | undefined)?.confirmationId;
    if (!confirmationId) throw new Error("Neo could not prepare that change. Try again.");
    return confirmationId;
  };

  const runAction = async (group: SearchGroup, action: string) => {
    if (action === "delete_search") {
      try {
        setActionError(undefined);
        const confirmationId = await stageConfirmation(group, action);
        setDeleting({ group, confirmationId });
      } catch (failure) {
        setActionError(messageOf(failure));
      }
      return;
    }
    try {
      setActionError(undefined);
      const confirmationId = await stageConfirmation(group, action);
      await searchAgentApi.confirmAction(group.searchId, action, confirmationId);
      await agent.refreshSearches();
      setNotice(
        action === "pause_search"
          ? "Search paused. Its alerts have stopped."
          : action === "resume_search"
            ? "Search active again."
            : action === "complete_search"
              ? "Search completed. It stays in your history."
              : "Search updated.",
      );
    } catch (failure) {
      setActionError(messageOf(failure));
      await agent.refreshSearches();
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    setActionError(undefined);
    try {
      await searchAgentApi.confirmAction(deleting.group.searchId, "delete_search", deleting.confirmationId);
      setDeleting(null);
      await agent.refreshSearches();
      setNotice("Search deleted. Its alerts have stopped.");
    } catch (failure) {
      setActionError(messageOf(failure));
    } finally {
      setDeleteBusy(false);
    }
  };

  const cancelDelete = () => {
    setDeleting(null);
    void agent.refreshSearches();
  };

  const group = deleting?.group;

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <SearchesScreen
        groups={groups}
        loading={agent.loading}
        error={actionError ?? agent.error}
        notice={notice ?? agent.notice}
        refreshing={agent.refreshing}
        deleting={
          group
            ? {
                title: `${group.criteria.apartmentType ?? "Apartment"} · ${group.criteria.areaLabel ?? "Area not set"}`,
                rentLimit: formatRentLimit(group.budget?.maxRentMinorUnits, group.budget?.maxRentPeriod),
              }
            : null
        }
        deleteBusy={deleteBusy}
        onRefresh={() => void agent.refreshSearches()}
        onRetry={() => void agent.loadSearches()}
        onDismissError={() => {
          setActionError(undefined);
          agent.clearError();
        }}
        onDismissNotice={() => {
          setNotice(undefined);
          agent.clearNotice();
        }}
        onBack={back}
        onStartAnother={() => void startAnother()}
        onOpenSearch={openSearch}
        onAction={(group, action) => void runAction(group, action)}
        onConfirmDelete={() => void confirmDelete()}
        onCancelDelete={cancelDelete}
      />
    </View>
  );
}
