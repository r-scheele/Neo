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
              <StaffRow
                first
                icon={<TrustIcon name="flag" size={22} tone="ink" />}
                title="Listing moderation"
                subtitle="Pending, reported and rejected listings"
                trailing={<CountBadge value={pendingListings} />}
                onPress={() => open("/homes/staff-operations/moderation")}
              />
              <StaffRow
                icon={<TrustIcon name="shield" size={22} tone="ink" />}
                title="Abuse review"
                subtitle="Reports by severity"
                trailing={<CountBadge value={openReports} />}
                onPress={() => open("/homes/staff-operations/abuse")}
              />
              <StaffRow
                icon={<TrustIcon name="ticket" size={22} tone="ink" />}
                title="Access passes"
                subtitle="Grant and revoke passes"
                onPress={() => open("/homes/staff-operations/passes")}
              />
              <StaffRow
                icon={<TrustIcon name="history" size={22} tone="ink" />}
                title="Activity history"
                subtitle="Audit history by actor, subject and action"
                onPress={() => open("/homes/staff-operations/audit")}
              />
              <StaffRow
                icon={<TrustIcon name="chart" size={22} tone="ink" />}
                title="Performance"
                subtitle="Recorded numbers by date range"
                onPress={() => open("/homes/staff-operations/performance")}
              />
              <StaffRow
                icon={<TrustIcon name="rocket" size={22} tone="ink" />}
                title="Launch controls"
                subtitle="Feature flags, testers and launch checklist"
                trailing={<CountBadge value={activeTesters} />}
                onPress={() => open("/homes/staff-operations/launch")}
              />
            </ListGroup>
          )}
        </View>
      </ScrollView>
    </StaffGate>
  );
}
