import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useCallback, useState } from "react";
import { KeyboardAvoidingView, Platform, RefreshControl, ScrollView, View } from "react-native";

import { Skeleton, Text } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";
import { inspectionErrorMessage, useInspectionRequest } from "@/features/homes/inspection-trust/hooks";
import { useInspectionTrust } from "@/features/homes/inspection-trust/provider";
import { InspectorReportForm } from "@/features/homes/inspection-trust/components/inspector-report-form";
import { ReportCard } from "@/features/homes/inspection-trust/components/report-card";
import { cancellationOutcome, canCancel, canDispute, formatSlotTime, inspectionDisputeReviewAlert } from "@/features/homes/inspection-trust/state";
import {
  ErrorBanner,
  Field,
  FlowAlert,
  FlowButton,
  FlowSheet,
  PageHeading,
  PhotoThumb,
  SummaryRows,
  Timeline,
  TextLink,
  inspectionStatusAlert,
  inspectionTimeline,
  naira,
} from "@/features/homes/trust-flow";
import { FactRows, useAgentName, useListingLookup } from "@/features/homes/trust-flow/inspection-ui";

/**
 * One inspection, from the request through the report. It shows the same
 * five-step timeline the handoff uses, the booked facts, and a dispute route
 * that keeps the report on file while staff decide.
 */
export default function InspectionStatusScreen() {
  const params = useLocalSearchParams<{ requestId?: string }>();
  const router = useRouter();
  const client = useInspectionTrust();
  const { session } = useLocalAuth();
  const { data, error, retry, refresh, refreshing, refreshError, clearRefreshError } = useInspectionRequest(params.requestId);
  const lookup = useListingLookup();

  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [disputeOpen, setDisputeOpen] = useState(false);
  const [disputeReason, setDisputeReason] = useState("");
  const [disputeDetails, setDisputeDetails] = useState("");
  const [clockNow, setClockNow] = useState(Date.now);
  useFocusEffect(useCallback(() => {
    const timer = setInterval(() => setClockNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []));

  const request = data?.request;
  const booking = data?.booking;
  const report = data?.report ?? null;
  const listing = request?.listingSummary ?? lookup(request?.listingId);
  const agentName = useAgentName(request?.listingId, booking?.agentId ?? request?.agentId);
  const now = clockNow + (data?.clockOffsetMs ?? 0);
  const isRequester = !!session && session.participantId === request?.requesterParticipantId;
  const outcome = cancellationOutcome(booking, now);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/inspection-trust/requests" as never);
  };

  const cancel = async () => {
    if (!booking) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await client.cancel({
        requestId: params.requestId!,
        bookingId: booking.id,
        expectedCancellationFeeMinorUnits: outcome.feeMinorUnits,
        reason: "Cancelled from the app",
      });
      setCancelOpen(false);
      setNotice(
        (result.cancellationFeeAppliedMinorUnits ?? 0) === 0
          ? "The inspection was cancelled. No cancellation fee applies."
          : `The inspection was cancelled. The quoted cancellation fee of ${naira(result.cancellationFeeAppliedMinorUnits ?? 0)} applies.`,
      );
      await refresh();
    } catch (caught) {
      setActionError(inspectionErrorMessage(caught as Error));
    } finally {
      setBusy(false);
    }
  };

  const dispute = async () => {
    if (!booking || !disputeReason.trim()) return;
    setBusy(true);
    setActionError(null);
    try {
      await client.dispute({
        requestId: params.requestId!,
        bookingId: booking.id,
        reason: disputeReason.trim(),
        ...(disputeDetails.trim() ? { details: disputeDetails.trim() } : {}),
      });
      setDisputeOpen(false);
      setDisputeReason("");
      setDisputeDetails("");
      setNotice("Homes staff will look at your dispute. The inspection report stays on file until they decide.");
      await refresh();
    } catch (caught) {
      setActionError(inspectionErrorMessage(caught as Error));
    } finally {
      setBusy(false);
    }
  };

  const alert = request ? inspectionDisputeReviewAlert(request) ?? inspectionStatusAlert(request.status) : null;
  const timeline = request ? inspectionTimeline(request.status) : [];

  return (
    <KeyboardAvoidingView className="flex-1 bg-surface" behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <StatusBar style="dark" />
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="pb-10"
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
      >
        <PageHeading title="Inspection" onBack={back} />

        {actionError ? (
          <View className="mt-3 px-5">
            <FlowAlert tone="danger" message={actionError} onDismiss={() => setActionError(null)} />
          </View>
        ) : null}
        {notice ? (
          <View className="mt-3 px-5">
            <FlowAlert tone="success" message={notice} onDismiss={() => setNotice(null)} />
          </View>
        ) : null}
        {refreshError ? (
          <View className="mt-3 px-5">
            <ErrorBanner message={inspectionErrorMessage(refreshError)} onRetry={clearRefreshError} />
          </View>
        ) : null}
        {error && data ? <View className="mt-3 px-5"><ErrorBanner message={inspectionErrorMessage(error)} onRetry={retry} /></View> : null}

        {!data ? (
          error ? (
            <View className="mt-4 px-5">
              <ErrorBanner message={inspectionErrorMessage(error)} onRetry={retry} />
            </View>

          ) : (
            <View className="mt-6 gap-4 px-5">
              <Skeleton className="h-56 w-full rounded-lg" />
              <Skeleton className="h-40 w-full rounded-lg" />
            </View>
          )
        ) : (
          <>
            {alert && (request!.status === "cancelled" || request!.status === "expired" || request!.status === "disputed") ? (
              <View className="mt-4 px-5">
                <FlowAlert
                  tone={alert.tone === "danger" ? "danger" : "neutral"}
                  title={alert.title}
                  message={alert.detail}
                />
              </View>
            ) : null}

            <View className="mt-6 px-5">
              <Timeline items={timeline} />
            </View>

            <View className="mt-4 px-5">
              <View className="rounded-lg border border-border bg-surface p-4">
                <View className="flex-row items-center gap-3.5">
                  <PhotoThumb size={56} />
                  <View className="min-w-0 flex-1">
                    <Text variant="label" className="font-jakarta-semibold" numberOfLines={2}>
                      {listing
                        ? [listing.apartmentType, listing.areaLabel].filter(Boolean).join(" · ")
                        : "Apartment listing"}
                    </Text>
                    <Text variant="caption" tone="muted" className="mt-1 tabular-nums">
                      {listing && listing.rentMinorUnits !== null
                        ? `${naira(listing.rentMinorUnits)}${listing.rentPeriod ? ` ${listing.rentPeriod}` : ""}`
                        : "Rent not set"}
                    </Text>
                  </View>
                </View>
                <View className="mt-2">
                  <FactRows
                    rows={[
                      { label: "Time", value: booking ? formatSlotTime(booking.startsAt) : "Not scheduled" },
                      { label: "Agent", value: agentName ?? (booking ? "Inspection agent" : "Not assigned") },
                      ...(booking ? [{ label: "Inspection fee", value: naira(booking.feeMinorUnits) }] : []),
                    ]}
                  />
                  {booking ? <View className="mt-2 gap-1"><Text variant="label">Booked scope</Text><Text variant="caption" tone="muted">{booking.scope}</Text></View> : null}
                </View>
              </View>
            </View>

            {request ? <View className="mt-6 gap-3 px-5">
              {request.status === "pending_assignment" && isRequester ? <FlowButton title="Compare offers received" onPress={() => router.push({ pathname: "/homes/inspection-trust/offers", params: { requestId: request.id } } as never)} /> : null}
              {booking ? <FlowButton title="Inspection payments and recipient status" variant="secondary" onPress={() => router.push({ pathname: "/homes/inspection-trust/payments", params: { requestId: request.id } } as never)} /> : null}
            </View> : null}

            {request?.status === "awaiting_confirmation" && request.quote && isRequester ? (
              <View className="mt-6 px-5">
                <FlowButton title="Review quote and choose a time" onPress={() => router.push({ pathname: "/homes/inspection-trust/confirm", params: { requestId: request.id } })} />
              </View>
            ) : null}

            {booking && isRequester && canCancel(booking, now) ? (
              <View className="mt-6 items-center px-5">
                <FlowButton title="Cancel inspection" variant="text" tone="danger" onPress={() => setCancelOpen(true)} />
              </View>
            ) : null}

            {booking && data.canSubmitEvidence && !report && ["confirmed", "rescheduled", "in_progress"].includes(booking.status) ? (
              <View className="mt-6 px-5">
                {now >= Date.parse(booking.startsAt) ? <InspectorReportForm booking={booking} refresh={refresh} />
                  : <FlowAlert message={`You can add observations when the visit starts: ${formatSlotTime(booking.startsAt)}.`} />}
              </View>
            ) : null}

            {report || data.evidence.length > 0 ? (
              <View className="mt-8 px-5">
                <ReportCard report={report} evidence={data.evidence} />
                {booking && isRequester && canDispute(booking) && request!.status !== "disputed" ? (
                  <View className="mt-4 gap-1">
                    <Text variant="caption" tone="muted">
                      You can dispute this report.
                    </Text>
                    <View className="flex-row">
                      <TextLink label="Dispute this report" onPress={() => setDisputeOpen(true)} className="min-h-9" />
                    </View>
                  </View>
                ) : null}
              </View>
            ) : null}
          </>
        )}
      </ScrollView>

      <FlowSheet visible={cancelOpen} title="Cancel inspection" onClose={() => setCancelOpen(false)}>
        <View className="mt-4">
          <SummaryRows
            rows={[
              { label: "Cancellation fee", value: outcome.insideWindow ? "No fee" : naira(outcome.feeMinorUnits) },
              { label: "Time", value: booking ? formatSlotTime(booking.startsAt) : "—" },
            ]}
          />
        </View>
        <View className="mb-2 mt-4 gap-3">
          <FlowButton title="Cancel inspection" variant="dangerfill" loading={busy} onPress={() => void cancel()} />
          <FlowButton title="Not now" variant="secondary" disabled={busy} onPress={() => setCancelOpen(false)} />
        </View>
      </FlowSheet>

      <FlowSheet visible={disputeOpen} title="Dispute this report" onClose={() => setDisputeOpen(false)}>
        <View className="mt-4 gap-4">
          <Field label="Reason" value={disputeReason} onChangeText={setDisputeReason} placeholder="The report does not match the flat" editable={!busy} />
          <Field
            label="Details"
            value={disputeDetails}
            onChangeText={setDisputeDetails}
            placeholder="The bathroom is not as described"
            multiline
            editable={!busy}
          />
        </View>
        <Text variant="caption" tone="muted" className="mt-3">
          Homes staff will look at your dispute. The inspection report stays on file until they decide.
        </Text>
        <View className="mb-2 mt-4 gap-3">
          <FlowButton title="Dispute this report" disabled={!disputeReason.trim()} loading={busy} onPress={() => void dispute()} />
          <FlowButton title="Not now" variant="secondary" disabled={busy} onPress={() => setDisputeOpen(false)} />
        </View>
      </FlowSheet>

    </KeyboardAvoidingView>
  );
}
