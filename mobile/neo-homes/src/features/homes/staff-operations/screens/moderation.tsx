import { useRouter } from "expo-router";
import { useState } from "react";
import { RefreshControl, ScrollView, View } from "react-native";

import { ListGroup, Pill } from "@/components/homes/handoff";
import { SegmentedControl, Text } from "@/components/ui";
import { staffApi } from "@/features/homes/staff-operations/api";
import type { StaffListingItem } from "@/features/homes/staff-operations/types";
import {
  ageLabel,
  CenteredEmpty,
  ErrorBanner,
  listingModerationPill,
  PageHeading,
  SkeletonRows,
  StaffGate,
  StaffListRow,
  TrustIcon,
  useStaffBack,
  useStaffResource,
} from "@/features/homes/trust-flow";

type Tab = "pending" | "reported" | "rejected";

function submitterLine(listing: StaffListingItem): string {
  return `Submitted by lister · ${ageLabel(listing.updatedAt)}`;
}

function inTab(listing: StaffListingItem, tab: Tab): boolean {
  if (tab === "pending") return listing.status === "review";
  if (tab === "reported") return listing.openReportCount > 0;
  return listing.status === "rejected";
}

/** Listing moderation: the queue of listings waiting on a recorded decision. */
export default function StaffModerationScreen() {
  const router = useRouter();
  const back = useStaffBack();
  const [tab, setTab] = useState<Tab>("pending");
  const { data, loading, refreshing, error, refreshError, refresh, retry } = useStaffResource("staff-moderation", () =>
    staffApi.listings({ limit: 100, offset: 0 }),
  );

  const listings = (data?.listings ?? []).filter((listing) => inTab(listing, tab));

  return (
    <StaffGate>
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="pb-10"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      >
        <PageHeading staff title="Listing moderation" onBack={back} />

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

        <View className="mt-3 px-5">
          <SegmentedControl<Tab>
            options={[
              { value: "pending", label: "Pending" },
              { value: "reported", label: "Reported" },
              { value: "rejected", label: "Rejected" },
            ]}
            value={tab}
            onChange={setTab}
          />
        </View>

        <View className="mt-3 px-5">
          {loading ? (
            <SkeletonRows count={3} />
          ) : listings.length === 0 ? (
            <CenteredEmpty
              className="mt-16"
              icon="clipboard"
              title={tab === "pending" ? "Nothing pending" : tab === "reported" ? "No reported listings" : "No rejected listings"}
            />
          ) : (
            <ListGroup>
              {listings.map((listing, index) => {
                const pill = listingModerationPill(listing.status, listing.openReportCount);
                const title = [listing.apartmentType || "Apartment", listing.areaLabel || "Area not supplied"].join(" · ");
                return (
                  <StaffListRow
                    key={listing.id}
                    first={index === 0}
                    icon={<TrustIcon name="image" size={22} tone="ink" />}
                    title={title}
                    meta={submitterLine(listing)}
                    pill={<Pill label={pill.label} tone={pill.tone} icon={pill.tone === "info" ? "clock" : pill.tone === "danger" ? "warning" : "checkCircle"} />}
                    onPress={() => router.push(`/homes/staff-operations/moderation/${listing.id}` as never)}
                  />
                );
              })}
            </ListGroup>
          )}
        </View>

        {!loading && listings.length > 0 ? (
          <View className="mt-3 px-5">
            <Text variant="footnote" tone="muted">
              Every decision is recorded.
            </Text>
          </View>
        ) : null}
      </ScrollView>
    </StaffGate>
  );
}
