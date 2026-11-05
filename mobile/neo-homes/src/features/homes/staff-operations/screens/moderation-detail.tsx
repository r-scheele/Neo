import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { EmptyBlock, Pill } from "@/components/homes/handoff";
import { Skeleton, Text } from "@/components/ui";
import { staffApi } from "@/features/homes/staff-operations/api";
import type { StaffListingItem } from "@/features/homes/staff-operations/types";
import {
  ageLabel,
  ConfirmationSheet,
  dateLabel,
  dateTimeLabel,
  ErrorBanner,
  Field,
  FlowAlert,
  FlowButton,
  listingModerationPill,
  naira,
  PageHeading,
  ScreenFooter,
  StaffGate,
  Timeline,
  useStaffBack,
  useStaffResource,
  words,
  type TimelineEntry,
} from "@/features/homes/trust-flow";
import { FactRows } from "@/features/homes/trust-flow/inspection-ui";

type Decision = "approve" | "reject";

function history(listing: StaffListingItem): TimelineEntry[] {
  const items: TimelineEntry[] = [
    { label: "Draft created", state: "done", detail: dateTimeLabel(listing.createdAt) },
  ];
  if (listing.publishedAt) items.push({ label: "Published", state: "done", detail: dateTimeLabel(listing.publishedAt) });
  items.push({
    label: listing.status === "rejected" ? "Rejected" : "Pending review",
    state: "current",
    now: true,
    detail: dateTimeLabel(listing.updatedAt),
  });
  return items;
}

/** One listing's moderation record: facts, history and the recorded decision. */
export default function StaffModerationDetailScreen() {
  const params = useLocalSearchParams<{ id?: string }>();
  const back = useStaffBack();
  const { data, loading, error, retry, refresh } = useStaffResource(`staff-moderation-${params.id}`, async () => {
    const result = await staffApi.listings({ limit: 100, offset: 0 });
    return result.listings.find((listing) => listing.id === params.id);
  });

  const [decision, setDecision] = useState<Decision | undefined>(undefined);
  const [reason, setReason] = useState("");
  const [expiry, setExpiry] = useState("");
  const [reasonMissing, setReasonMissing] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [staged, setStaged] = useState<{ token: string; displayedSummary: string } | null>(null);
  const [recorded, setRecorded] = useState<{ outcome: string; at: string } | null>(null);

  const listing = data;
  const title = listing ? [listing.apartmentType || "Apartment", listing.areaLabel || "Area not supplied"].join(" · ") : "Listing";

  const stage = async () => {
    if (!listing) return;
    if (!decision) {
      setFormError("Choose Approve or Reject first.");
      return;
    }
    if (!reason.trim()) {
      setReasonMissing(true);
      return;
    }
    if (decision === "approve" && !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) {
      setFormError("Add the badge expiry date in year-month-day form.");
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const result = await staffApi.stageAction(decision === "approve" ? "approve_verified" : "reject_listing", {
        subjectId: listing.id,
        reason: reason.trim(),
        ...(decision === "approve" ? { options: { expiresAt: `${expiry}T23:59:59.999Z` } } : {}),
      });
      setStaged({ token: result.token, displayedSummary: result.displayedSummary });
      setConfirmOpen(true);
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "The decision could not be staged.");
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!listing || !staged) return;
    setBusy(true);
    setFormError(null);
    try {
      const result = await staffApi.confirmAction(decision === "approve" ? "approve_verified" : "reject_listing", {
        subjectId: listing.id,
        token: staged.token,
      });
      setRecorded({ outcome: String(result.outcome), at: new Date().toISOString() });
      setConfirmOpen(false);
      setStaged(null);
      await refresh();
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "The decision could not be recorded.");
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <StaffGate>
        <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never">
          <PageHeading staff title="Listing moderation" onBack={back} />
          <View className="mt-5 gap-4 px-5">
            <Skeleton className="h-8 w-3/4 rounded-sm" />
            <Skeleton className="h-48 w-full rounded-lg" />
            <Skeleton className="h-40 w-full rounded-lg" />
          </View>
        </ScrollView>
      </StaffGate>
    );
  }

  if (error || !listing) {
    return (
      <StaffGate>
        <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never">
          <PageHeading staff title="Listing moderation" onBack={back} />
          {error ? (
            <View className="mt-3 px-5">
              <ErrorBanner onRetry={retry} />
            </View>
          ) : (
            <EmptyBlock className="mt-16" icon="searchOff" title="Listing not found" message="This listing is not available in the moderation queue." />
          )}
        </ScrollView>
      </StaffGate>
    );
  }

  const pill = listingModerationPill(listing.status, listing.openReportCount);
  const decidedLabel = decision === "approve" ? "Approve" : "Reject";

  return (
    <StaffGate>
      <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never" contentContainerClassName="pb-8">
        <PageHeading staff title={title} subtitle={`Submitted by lister · ${ageLabel(listing.updatedAt)}`} onBack={back} />

        {recorded ? (
          <View className="mt-4 px-5">
            <FlowAlert
              tone="success"
              title="Decision recorded"
              message={`${words(recorded.outcome)} · ${dateTimeLabel(recorded.at)} · Staff`}
            />
          </View>
        ) : null}
        {formError && !confirmOpen ? (
          <View className="mt-3 px-5">
            <FlowAlert tone="danger" message={formError} onDismiss={() => setFormError(null)} />
          </View>
        ) : null}

        <View className="mt-4 px-5">
          <View className="rounded-lg border border-border bg-surface p-3.5">
            <View className="flex-row items-center justify-between gap-3">
              <Pill label={pill.label} tone={pill.tone} icon={pill.tone === "info" ? "clock" : "warning"} />
              <Text variant="footnote" tone="muted">
                {`${listing.mediaSummary.total} photos`}
              </Text>
            </View>
            <View className="mt-1">
              <FactRows
                rows={[
                  {
                    label: "Rent",
                    value: `${listing.rentMinorUnits === undefined ? "—" : naira(listing.rentMinorUnits)}${listing.rentPeriod ? ` ${listing.rentPeriod}` : ""}`,
                  },
                  { label: "Other fees", value: listing.feesConfirmed ? "Confirmed" : "Not recorded" },
                  { label: "Availability", value: dateLabel(listing.availabilityDate) },
                  { label: "Public area", value: listing.areaLabel || "Area not supplied" },
                ]}
              />
            </View>
          </View>
        </View>

        <View className="mt-4 px-5">
          <Text variant="label" className="mb-2 font-jakarta-semibold">
            History
          </Text>
          <Timeline items={history(listing)} />
        </View>

        {!recorded ? (
          <>
            <View className="mt-4 px-5">
              <Text variant="label" className="mb-2 font-jakarta-semibold">
                Decision
              </Text>
              <DecisionPicker value={decision} onChange={(next) => { setDecision(next); setFormError(null); }} />
            </View>

            <View className="mt-3 px-5">
              <Field
                label="Reason"
                value={reason}
                onChangeText={(value) => {
                  setReason(value);
                  if (value.trim()) setReasonMissing(false);
                }}
                placeholder="Why this decision is right"
                multiline
                editable={!busy}
              />
              {reasonMissing ? (
                <Text variant="caption" tone="danger" className="mt-2">
                  Add a reason.
                </Text>
              ) : null}
            </View>

            {decision === "approve" ? (
              <View className="mt-3 px-5">
                <Field
                  label="Badge valid through (YYYY-MM-DD)"
                  value={expiry}
                  onChangeText={setExpiry}
                  placeholder="2027-01-31"
                  autoCapitalize="none"
                  editable={!busy}
                />
              </View>
            ) : null}
          </>
        ) : (
          <View className="mt-4 px-5">
            <View className="rounded-lg border border-border bg-surface px-4">
              <FactRows
                rows={[
                  { label: "Decision", value: decidedLabel },
                  { label: "Reason", value: reason.trim() || "—" },
                ]}
              />
            </View>
            <Text variant="footnote" tone="muted" className="mt-4">
              Every decision is recorded.
            </Text>
          </View>
        )}
      </ScrollView>

      <ScreenFooter showNote={false}>
        {recorded ? (
          <FlowButton title="Back to queue" onPress={back} />
        ) : (
          <FlowButton title="Stage decision" loading={busy} onPress={() => void stage()} />
        )}
      </ScreenFooter>

      <ConfirmationSheet
        visible={confirmOpen}
        title={`${decidedLabel} this listing?`}
        rows={[
          { label: "Listing", value: title },
          { label: "Decision", value: decidedLabel },
          { label: "Reason", value: reason.trim() || "—" },
        ]}
        confirmLabel={decision === "approve" ? "Approve listing" : "Reject listing"}
        busy={busy}
        error={formError}
        onConfirm={() => void confirm()}
        onClose={() => {
          if (!busy) {
            setConfirmOpen(false);
            setStaged(null);
          }
        }}
        onDismissError={() => setFormError(null)}
      />
    </StaffGate>
  );
}

/** The handoff's two-option segmented decision. */
function DecisionPicker({ value, onChange }: { value: Decision | undefined; onChange: (value: Decision) => void }) {
  return (
    <View className="h-11 flex-row rounded-xl border border-border bg-surface-muted">
      {(["approve", "reject"] as const).map((option) => {
        const selected = value === option;
        return (
          <Pressable
            key={option}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            onPress={() => onChange(option)}
            className={`h-11 flex-1 items-center justify-center rounded-xl active:opacity-70 ${selected ? "border border-border bg-surface shadow-card" : ""}`}
          >
            <Text variant="segment" className={selected ? "font-jakarta-semibold" : undefined}>
              {option === "approve" ? "Approve" : "Reject"}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
