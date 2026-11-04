import { useRouter } from "expo-router";
import { RefreshControl, ScrollView, View } from "react-native";

import { ListGroup } from "@/components/homes/handoff";
import { staffApi } from "@/features/homes/staff-operations/api";
import {
  CountBadge,
  ErrorBanner,
  PageHeading,
  SkeletonRows,
  StaffGate,
  StaffRow,
  TrustIcon,
  useStaffBack,
  useStaffResource,
} from "@/features/homes/trust-flow";

/** The staff hub: one bounded list of the tools the session may open. */
export default function StaffHubScreen() {
  const router = useRouter();
  const back = useStaffBack("/home");
  const { data, loading, refreshing, error, refreshError, refresh, retry } = useStaffResource("staff-overview", () => staffApi.overview());

  const pendingListings = data ? data.listings.filter((listing) => listing.status === "review").length : 0;
  const openReports = data ? data.abuseReports.filter((report) => report.status === "open" || report.status === "reviewing").length : 0;
  const activeTesters = data ? data.launchControls.approvedTesters.filter((tester) => tester.status === "active").length : 0;
  const pendingInspections = data?.inspectionRequests.filter(request => request.status === "pending_assignment").length ?? 0;
  const tools = data ? [
    { allowed: data.capability.canModerateListings, icon: "flag" as const, title: "Listing moderation", subtitle: "Pending, reported and rejected listings", path: "/homes/staff-operations/moderation", count: pendingListings },
    { allowed: data.capability.canManageInspections, icon: "personCheck" as const, title: "Inspection operations", subtitle: "Inspector approvals, visit times and waiting requests", path: "/homes/staff-operations/inspections", count: pendingInspections },
    { allowed: data.capability.canReviewAbuseReports, icon: "shield" as const, title: "Abuse review", subtitle: "Reports by severity", path: "/homes/staff-operations/abuse", count: openReports },
    { allowed: data.capability.canManageAccessPasses, icon: "ticket" as const, title: "Access passes", subtitle: "Grant and revoke passes", path: "/homes/staff-operations/passes", count: undefined },
    { allowed: data.capability.canViewAuditHistory, icon: "history" as const, title: "Mover thank-you review", subtitle: "Occupancy checks and payment review", path: "/homes/mover-review", count: undefined },
    { allowed: data.capability.canViewAuditHistory, icon: "history" as const, title: "Activity history", subtitle: "Audit history by actor, subject and action", path: "/homes/staff-operations/audit", count: undefined },
    { allowed: data.capability.canViewPerformanceDashboard, icon: "chart" as const, title: "Performance", subtitle: "Recorded numbers by date range", path: "/homes/staff-operations/performance", count: undefined },
    { allowed: data.capability.canManageLaunchControls, icon: "rocket" as const, title: "Launch controls", subtitle: "Feature flags, testers and launch checklist", path: "/homes/staff-operations/launch", count: activeTesters },
  ].filter(tool => tool.allowed) : [];

  const open = (path: string) => router.push(path as never);

  return (
    <StaffGate>
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="pb-10"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      >
        <PageHeading staff title="Staff tools" onBack={back} />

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

        <View className="mt-5 px-5">
          {loading ? (
            <SkeletonRows count={6} />
          ) : (
            <ListGroup>
              {tools.map((tool, index) => <StaffRow key={tool.path} first={index === 0}
                icon={<TrustIcon name={tool.icon} size={22} tone="ink" />} title={tool.title} subtitle={tool.subtitle}
                trailing={tool.count === undefined ? undefined : <CountBadge value={tool.count} />} onPress={() => open(tool.path)} />)}
            </ListGroup>
          )}
        </View>
      </ScrollView>
    </StaffGate>
  );
}
