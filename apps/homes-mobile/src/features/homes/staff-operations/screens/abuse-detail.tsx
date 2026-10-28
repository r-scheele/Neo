import { useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { EmptyBlock, ListGroup } from "@/components/homes/handoff";
import { Skeleton, Text } from "@/components/ui";
import { staffApi } from "@/features/homes/staff-operations/api";
import type { StaffAbuseReportItem } from "@/features/homes/staff-operations/types";
import {
  ageLabel,
  ConfirmationSheet,
  dateTimeLabel,
  ErrorBanner,
  Field,
  FlowAlert,
  FlowButton,
  PageHeading,
  reportReasonLabel,
  ScreenFooter,
  StaffGate,
  Timeline,
  useStaffBack,
  useStaffResource,
  words,
  type TimelineEntry,
} from "@/features/homes/trust-flow";
import { FactRows } from "@/features/homes/trust-flow/inspection-ui";

type Outcome = "resolved" | "dismissed" | "escalated";

const OUTCOME_LABELS: Record<Outcome, string> = {
  resolved: "Resolve",
  dismissed: "Dismiss",
  escalated: "Escalate",
};

function reportHistory(report: StaffAbuseReportItem, now: string): TimelineEntry[] {
  return [
    { label: "Report sent", state: "done", detail: dateTimeLabel(report.createdAt) },
    { label: "In review", state: "current", now: true, detail: dateTimeLabel(report.reviewedAt ?? now) },
  ];
}

/** One abuse report: facts, history, and the single recorded outcome. */
export default function StaffAbuseDetailScreen() {
  const params = useLocalSearchParams<{ id?: string }>();
  const back = useStaffBack();
  const { data, loading, error, retry, refresh } = useStaffResource(`staff-abuse-${params.id}`, async () => {
    const result = await staffApi.reports({ limit: 100, offset: 0 });
    return result.reports.find((report) => report.id === params.id);
  });

  const [outcome, setOutcome] = useState<Outcome | undefined>(undefined);
  const [reason, setReason] = useState("");
  const [reasonMissing, setReasonMissing] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [staged, setStaged] = useState<{ token: string } | null>(null);
  const [recorded, setRecorded] = useState<{ outcome: string; at: string } | null>(null);

  const report = data;

  const stage = async () => {
    if (!report) return;
    if (!outcome) {
      setFormError("Choose an outcome first.");
      return;
    }
    if (!reason.trim()) {
      setReasonMissing(true);
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      const result = await staffApi.stageAction("resolve_abuse_report", {
        subjectId: report.id,
        reason: reason.trim(),
        options: { outcome },
      });
      setStaged({ token: result.token });
      setConfirmOpen(true);
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "The outcome could not be staged.");
    } finally {
      setBusy(false);
    }
  };

  const startReview = async () => {
    if (!report) return;
    setBusy(true);
    setFormError(null);
    try {
      await staffApi.reviewReport(report.id);
      await refresh();
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "The report could not be moved to review.");
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!report || !staged) return;
    setBusy(true);
    setFormError(null);
    try {
      const result = await staffApi.confirmAction("resolve_abuse_report", { subjectId: report.id, token: staged.token });
      setRecorded({ outcome: String(result.outcome), at: new Date().toISOString() });
      setConfirmOpen(false);
      setStaged(null);
      await refresh();
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "The outcome could not be recorded.");
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <StaffGate>
        <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never">
          <PageHeading staff title="Abuse review" onBack={back} />
          <View className="mt-5 gap-4 px-5">
            <Skeleton className="h-8 w-1/2 rounded-sm" />
            <Skeleton className="h-48 w-full rounded-lg" />
            <Skeleton className="h-32 w-full rounded-lg" />
          </View>
        </ScrollView>
      </StaffGate>
    );
  }

  if (error || !report) {
    return (
      <StaffGate>
        <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never">
          <PageHeading staff title="Abuse review" onBack={back} />
          {error ? (
            <View className="mt-3 px-5">
              <ErrorBanner onRetry={retry} />
            </View>
          ) : (
            <EmptyBlock className="mt-16" icon="searchOff" title="Report not found" message="This report is not available in the review queue." />
          )}
        </ScrollView>
      </StaffGate>
    );
  }

  const closed = report.status === "resolved" || report.status === "dismissed";
  const outcomeLabel = outcome ? OUTCOME_LABELS[outcome] : "";
  const listingLabel = [report.listingApartmentType || "Apartment", report.listingAreaLabel || "Area not supplied"].join(" · ");

  return (
    <StaffGate>
      <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never" contentContainerClassName="pb-8">
        <PageHeading staff title={reportReasonLabel(report.reason)} subtitle={`Report · ${ageLabel(report.createdAt)}`} onBack={back} />

        {recorded ? (
          <View className="mt-4 px-5">
            <FlowAlert tone="success" title="Recorded" message={`${words(recorded.outcome)} · ${dateTimeLabel(recorded.at)} · Staff`} />
            <Text variant="caption" tone="muted" className="mt-3">
              Outcome recorded. It cannot be changed.
            </Text>
          </View>
        ) : null}
        {formError && !confirmOpen ? (
          <View className="mt-3 px-5">
            <FlowAlert tone="danger" message={formError} onDismiss={() => setFormError(null)} />
          </View>
        ) : null}

        <View className="mt-4 px-5">
          <View className="rounded-lg border border-border bg-surface px-3.5 pb-3.5 pt-1.5">
            <FactRows
              rows={[
                { label: "Reason", value: reportReasonLabel(report.reason) },
                { label: "Listing", value: listingLabel },
                { label: "Reporter", value: "Anonymised member" },
              ]}
            />
            <View className="border-t border-border pt-3">
              <Text variant="caption" tone="muted">
                What happened
              </Text>
              <Text variant="caption" className="mt-1">
                {report.details || "No details were included."}
              </Text>
            </View>
            <View className="mt-3 flex-row items-center gap-2.5">
              <View className="size-10 items-center justify-center rounded-md bg-surface-muted">
                <Text variant="footnote" tone="muted">
                  —
                </Text>
              </View>
              <Text variant="caption" tone="muted">
                No evidence attachment is exposed by the service.
              </Text>
            </View>
          </View>
        </View>

        <View className="mt-4 px-5">
          <Text variant="label" className="mb-2 font-jakarta-semibold">
            History
          </Text>
          <Timeline items={reportHistory(report, new Date().toISOString())} />
        </View>

        {!closed && !recorded ? (
          <>
            {report.status === "open" ? (
              <View className="mt-4 items-start px-5">
                <FlowButton title="Start review" variant="text" loading={busy} onPress={() => void startReview()} />
              </View>
            ) : null}

            <View className="mt-4 px-5">
              <Text variant="label" className="mb-2 font-jakarta-semibold">
                Outcome
              </Text>
              <View className="h-11 flex-row rounded-xl border border-border bg-surface-muted">
                {(Object.keys(OUTCOME_LABELS) as Outcome[]).map((option) => {
                  const selected = outcome === option;
                  return (
                    <Pressable
                      key={option}
                      accessibilityRole="tab"
                      accessibilityState={{ selected }}
                      onPress={() => {
                        setOutcome(option);
                        setFormError(null);
                      }}
                      className={`h-11 flex-1 items-center justify-center rounded-xl active:opacity-70 ${selected ? "border border-border bg-surface shadow-card" : ""}`}
                    >
                      <Text variant="segment" className={selected ? "font-jakarta-semibold" : undefined}>
                        {OUTCOME_LABELS[option]}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View className="mt-3 px-5">
              <Field
                label="Reason"
                value={reason}
                onChangeText={(value) => {
                  setReason(value);
                  if (value.trim()) setReasonMissing(false);
                }}
                placeholder="Why this outcome is right"
                multiline
                editable={!busy}
              />
              {reasonMissing ? (
                <Text variant="caption" tone="danger" className="mt-2">
                  Add a reason.
                </Text>
              ) : null}
            </View>
          </>
        ) : null}

        {closed ? (
          <View className="mt-4 px-5">
            <ListGroup>
              <View className="px-4 py-3">
                <Text variant="caption" tone="muted">
                  Outcome
                </Text>
                <Text variant="body" className="mt-1 font-jakarta-medium">
                  {words(report.status)}
                </Text>
                {report.outcomeReason ? (
                  <Text variant="caption" tone="muted" className="mt-2">
                    {report.outcomeReason}
                  </Text>
                ) : null}
              </View>
            </ListGroup>
            <Text variant="footnote" tone="muted" className="mt-4">
              Every decision is recorded.
            </Text>
          </View>
        ) : null}
      </ScrollView>

      <ScreenFooter showNote={false}>
        {closed || recorded ? (
          <FlowButton title="Back to queue" onPress={back} />
        ) : (
          <FlowButton title="Record outcome" loading={busy} onPress={() => void stage()} />
        )}
      </ScreenFooter>

      <ConfirmationSheet
        visible={confirmOpen}
        title={`${outcomeLabel} this report?`}
        rows={[
          { label: "Report", value: reportReasonLabel(report.reason) },
          { label: "Outcome", value: outcomeLabel },
          { label: "Reason", value: reason.trim() || "—" },
        ]}
        confirmLabel={outcomeLabel}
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
