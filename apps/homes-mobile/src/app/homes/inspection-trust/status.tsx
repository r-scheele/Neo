import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useState } from "react";
import { Image, RefreshControl, ScrollView, View } from "react-native";

import { Skeleton, Text } from "@/components/ui";
import { inspectionErrorMessage, useInspectionRequest } from "@/features/homes/inspection-trust/hooks";
import { useInspectionTrust } from "@/features/homes/inspection-trust/provider";
import { cancellationOutcome, canCancel, canDispute, formatSlotTime } from "@/features/homes/inspection-trust/state";
import type { InspectionEvidence } from "@/features/homes/inspection-trust/types";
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
import { EvidenceGrid, FactRows, ReportChecklist, useAgentName, useListingLookup } from "@/features/homes/trust-flow/inspection-ui";

/**
 * One inspection, from the request through the report. It shows the same
 * five-step timeline the handoff uses, the booked facts, and a dispute route
 * that keeps the report on file while staff decide.
 */
const CLOCK_NOW = Date.now();

export default function InspectionStatusScreen() {
  const params = useLocalSearchParams<{ requestId?: string }>();
  const router = useRouter();
  const client = useInspectionTrust();
  const { data, error, retry, refresh, refreshing, refreshError, clearRefreshError } = useInspectionRequest(params.requestId);
  const lookup = useListingLookup();

  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [disputeOpen, setDisputeOpen] = useState(false);
  const [disputeReason, setDisputeReason] = useState("");
  const [disputeDetails, setDisputeDetails] = useState("");
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);

  const request = data?.request;
  const booking = data?.booking;
  const report = data?.report ?? null;
  const listing = lookup(request?.listingId);
  const agentName = useAgentName(request?.listingId, booking?.agentId ?? request?.agentId);
  const now = CLOCK_NOW + (data?.clockOffsetMs ?? 0);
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

  const openPhoto = async (evidence: InspectionEvidence) => {
    setPhotoBusy(true);
    setPhotoError(null);
    try {
      const photo = await client.getPhoto(evidence.requestId, evidence.id);
      setPhotoUri(photo.uri);
    } catch {
      setPhotoError("This photo could not be loaded.");
    } finally {
      setPhotoBusy(false);
    }
  };

  const alert = request ? inspectionStatusAlert(request.status) : null;
  const photos = (data?.evidence ?? []).filter((item) => item.kind === "photo");
  const timeline = request ? inspectionTimeline(request.status) : [];

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="pb-10"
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
                    ]}
                  />
                </View>
              </View>
            </View>

            {booking && !data.canSubmitEvidence && canCancel(booking, now) ? (
              <View className="mt-6 items-center px-5">
                <FlowButton title="Cancel inspection" variant="text" tone="danger" onPress={() => setCancelOpen(true)} />
              </View>
            ) : null}

            {report || photos.length > 0 ? (
              <View className="mt-8 px-5">
                <Text variant="title" accessibilityRole="header">
                  Report
                </Text>
                <EvidenceGrid photos={photos} onOpen={(evidence) => void openPhoto(evidence)} />
                {report ? <ReportChecklist report={report} /> : null}
                {photoBusy ? (
                  <Text variant="caption" tone="muted" className="mt-3">
                    Loading the photo…
                  </Text>
                ) : null}
                {photoError ? (
                  <Text variant="caption" tone="danger" className="mt-3">
                    {photoError}
                  </Text>
                ) : null}
                {booking && canDispute(booking) && request!.status !== "disputed" ? (
                  <View className="mt-4 gap-1">
                    <Text variant="caption" tone="muted">
                      You can dispute the report within 48 hours.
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

      <FlowSheet visible={!!photoUri} title="Inspection photo" onClose={() => setPhotoUri(null)}>
        {photoUri ? (
          <View className="mt-3">
            <Image source={{ uri: photoUri }} resizeMode="contain" className="h-72 w-full rounded-lg" accessibilityLabel="Inspection evidence photo" />
          </View>
        ) : null}
        <View className="mb-2 mt-4">
          <FlowButton title="Close" variant="secondary" onPress={() => setPhotoUri(null)} />
        </View>
      </FlowSheet>
    </View>
  );
}
