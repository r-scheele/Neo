import { useRouter } from "expo-router";
import { useMemo } from "react";
import { RefreshControl, ScrollView, View } from "react-native";

import { ListGroup } from "@/components/homes/handoff";
import { staffApi } from "@/features/homes/staff-operations/api";
import type { StaffAbuseReportItem } from "@/features/homes/staff-operations/types";
import {
  ageLabel,
  CenteredEmpty,
  CountBadge,
  ErrorBanner,
  PageHeading,
  reportReasonDanger,
  reportReasonLabel,
  SkeletonRows,
  StaffGate,
  StaffRow,
  TrustIcon,
  useStaffBack,
  useStaffResource,
} from "@/features/homes/trust-flow";

type ReasonGroup = { reason: string; count: number; latest: StaffAbuseReportItem };

function groupReports(reports: StaffAbuseReportItem[]): ReasonGroup[] {
  const groups = new Map<string, ReasonGroup>();
  for (const report of reports) {
    if (report.status !== "open" && report.status !== "reviewing") continue;
    const current = groups.get(report.reason);
    if (!current) groups.set(report.reason, { reason: report.reason, count: 1, latest: report });
    else {
      current.count += 1;
      if (Date.parse(report.updatedAt) > Date.parse(current.latest.updatedAt)) current.latest = report;
    }
  }
  return [...groups.values()].sort((left, right) => right.count - left.count);
}

/** Reports grouped by severity, exactly as the staff queue reads them. */
export default function StaffAbuseScreen() {
  const router = useRouter();
  const back = useStaffBack();
  const { data, loading, refreshing, error, refreshError, refresh, retry } = useStaffResource("staff-abuse", () =>
    staffApi.reports({ limit: 100, offset: 0 }),
  );

  const groups = useMemo(() => groupReports(data?.reports ?? []), [data]);

  return (
    <StaffGate>
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="pb-10"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      >
        <PageHeading staff title="Abuse review" subtitle="Reports by severity" onBack={back} />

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
            <SkeletonRows count={5} />
          ) : groups.length === 0 ? (
            <CenteredEmpty className="mt-16" icon="warning" title="No open reports" />
          ) : (
            <ListGroup>
              {groups.map((group, index) => (
                <StaffRow
                  key={group.reason}
                  first={index === 0}
                  icon={<TrustIcon name={reportReasonDanger(group.reason) ? "shieldWarning" : "flag"} size={22} tone={reportReasonDanger(group.reason) ? "danger" : "ink"} />}
                  dangerTile={reportReasonDanger(group.reason)}
                  title={reportReasonLabel(group.reason)}
                  subtitle={`${group.latest.listingAreaLabel || "Listing"} · ${ageLabel(group.latest.updatedAt)}`}
                  trailing={<CountBadge value={group.count} />}
                  onPress={() => router.push(`/homes/staff-operations/abuse/${group.latest.id}` as never)}
                />
              ))}
            </ListGroup>
          )}
        </View>
      </ScrollView>
    </StaffGate>
  );
}
