import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { Skeleton, Text } from "@/components/ui";
import { useLocalAuth } from "@/lib/auth/local-session";
import { inspectionErrorMessage, useInspectionRequest } from "@/features/homes/inspection-trust/hooks";
import { useInspectionTrust } from "@/features/homes/inspection-trust/provider";
import { formatSlotTime } from "@/features/homes/inspection-trust/state";
import { QuoteCard } from "@/features/homes/inspection-trust/components/quote-card";
import { SlotPicker } from "@/features/homes/inspection-trust/components/slot-picker";
import { ErrorBanner, FlowAlert, FlowButton, FlowSheet, PageHeading, SummaryRows, ScreenFooter } from "@/features/homes/trust-flow";
import { ListingSummaryCard, useAgentName } from "@/features/homes/trust-flow/inspection-ui";

/** The requester reviews recorded terms and deliberately chooses an open time. */
export default function ConfirmInspectionScreen() {
  const params = useLocalSearchParams<{ requestId?: string }>();
  const router = useRouter();
  const client = useInspectionTrust();
  const { session } = useLocalAuth();
  const { data, error, retry, refresh } = useInspectionRequest(params.requestId);
  const request = data?.request;
  const slots = data?.slots ?? [];
  const [selectedSlotId, setSelectedSlotId] = useState<string>();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const agentName = useAgentName(request?.listingId, request?.agentId);

  const back = () => router.canGoBack() ? router.back() : router.replace("/homes/inspection-trust/requests" as never);
  const openStatus = () => router.replace({ pathname: "/homes/inspection-trust/status", params: { requestId: params.requestId } });
  const quote = request?.quote;
  const selectedSlot = slots.find(slot => slot.id === selectedSlotId);
  const ownRequest = !!session && session.participantId === request?.requesterParticipantId;
  const canBook = ownRequest && request?.status === "awaiting_confirmation" && !!quote && quote.feeMinorUnits === 0 && !!selectedSlot;

  const confirm = async () => {
    if (!canBook || !request || !quote || !selectedSlot || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await client.confirm({ requestId: request.id, slotId: selectedSlot.id, expectedQuoteVersion: quote.quoteVersion });
      setReviewOpen(false);
      setConfirmed(true);
    } catch (caught) {
      setActionError(inspectionErrorMessage(caught as Error));
      setReviewOpen(false);
      setSelectedSlotId(undefined);
      await refresh();
    } finally { setBusy(false); }
  };

  return <View className="flex-1 bg-surface">
    <StatusBar style="dark" />
    <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never" contentContainerClassName="pb-8">
      <PageHeading title="Review inspection" subtitle="Read the offered scope and cancellation terms, then choose your visit time." onBack={back} />
      <View className="gap-4 px-5 pt-4">
        {error && <ErrorBanner message={inspectionErrorMessage(error)} onRetry={retry} />}
        {!params.requestId && <FlowAlert message="That inspection request was not found. Go back to My inspections." />}
        {actionError && <FlowAlert tone="danger" message={actionError} onDismiss={() => setActionError(null)} />}
        {!data && !error && params.requestId ? <><Skeleton className="h-20 w-full rounded-lg" /><Skeleton className="h-44 w-full rounded-lg" /></> : request && <>
          <ListingSummaryCard listingId={request.listingId} summary={request.listingSummary} />
          <Text variant="label">Inspector: {agentName ?? "Assigned inspection agent"}</Text>
          <Text variant="caption" tone="muted">You requested: {request.scope}</Text>
          {quote ? <QuoteCard quote={quote} /> : <FlowAlert message="Homes is still finding an inspector. No visit is booked." />}
          {!ownRequest && <FlowAlert message="Only the renter who requested this inspection can book it." />}
          {quote && ownRequest && request.status === "awaiting_confirmation" && <>
            {quote.feeMinorUnits > 0 && <FlowAlert message="Payment is not available. This quote cannot be booked here and no money will be collected." />}
            <Text variant="title">Choose a visit time</Text>
            <SlotPicker slots={slots} selectedSlotId={selectedSlotId} onSelect={slot => setSelectedSlotId(slot.id)} emptyMessage="No open times right now. Return to My inspections and refresh later to check for new times. Nothing is booked." />
          </>}
        </>}
      </View>
    </ScrollView>
    <ScreenFooter showNote={false}>
      <FlowButton title="Review booking" disabled={!canBook || busy} onPress={() => setReviewOpen(true)} />
    </ScreenFooter>
    <FlowSheet visible={reviewOpen} title="Confirm inspection" onClose={() => { if (!busy) setReviewOpen(false); }}>
      <View className="mt-4 gap-4">
        <SummaryRows rows={[{ label: "Inspector", value: agentName ?? "Assigned inspection agent" }, { label: "Time", value: selectedSlot ? `${formatSlotTime(selectedSlot.startsAt)} to ${formatSlotTime(selectedSlot.endsAt)}` : "Choose a time" }]} />
        {quote && <QuoteCard quote={quote} />}
        <FlowButton title="Confirm inspection" disabled={!canBook} loading={busy} onPress={confirm} />
        <FlowButton title="Not now" variant="secondary" disabled={busy} onPress={() => setReviewOpen(false)} />
      </View>
    </FlowSheet>
    <FlowSheet visible={confirmed} title="Visit scheduled" onClose={openStatus}>
      <View className="mt-4 gap-4">
        <Text>{selectedSlot ? formatSlotTime(selectedSlot.startsAt) : "Visit scheduled"}</Text>
        <Text variant="caption" tone="muted">No payment was taken. Your inspection and report will appear in My inspections.</Text>
        <FlowButton title="View my inspection" onPress={openStatus} />
      </View>
    </FlowSheet>
  </View>;
}
