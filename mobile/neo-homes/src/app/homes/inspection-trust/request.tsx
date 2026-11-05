import { InspectionRequestComposer } from "@/features/homes/inspection-trust/marketplace";
import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";

import { Skeleton, Text } from "@/components/ui";
import { inspectionErrorMessage, useInspectionAgents } from "@/features/homes/inspection-trust/hooks";
import { SlotPicker } from "@/features/homes/inspection-trust/components/slot-picker";
import { inspectionTrustErrorMessage } from "@/features/homes/inspection-trust/client";
import { useInspectionTrust } from "@/features/homes/inspection-trust/provider";
import type { InspectionRequest, InspectionSlot } from "@/features/homes/inspection-trust/types";
import {
  Field,
  FlowAlert,
  FlowButton,
  PageHeading,
  ScreenFooter,
  SelectChip,
  TextLink,
  requestPill,
} from "@/features/homes/trust-flow";
import { ListingSummaryCard, QuotePanel, SCOPE_CHOICES } from "@/features/homes/trust-flow/inspection-ui";

type QuoteState = "none" | "quote" | "requested" | "changed";

/**
 * Ask for an inspection: choose what the agent checks, read the quote and
 * confirm the time. Nothing is booked or charged from this screen.
 */
function ExistingRequestInspectionScreen() {
  const params = useLocalSearchParams<{
    listingId?: string;
    listingLabel?: string;
    agentId?: string;
    requestId?: string;
    conflict?: string;
    previousFee?: string;
  }>();
  const router = useRouter();
  const client = useInspectionTrust();
  const agents = useInspectionAgents(params.listingId);

  const [request, setRequest] = useState<InspectionRequest | null>(null);
  const [slots, setSlots] = useState<InspectionSlot[]>([]);
  const [selectedSlotId, setSelectedSlotId] = useState<string | undefined>(undefined);
  const [showSlots, setShowSlots] = useState(false);
  const [chips, setChips] = useState<string[]>([]);
  const [customCheck, setCustomCheck] = useState("");
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(!!params.requestId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const agentName = agents.data?.agents.find((agent) => agent.id === (params.agentId ?? request?.agentId))?.displayName;
  const noAgent = !params.agentId && !!agents.data && agents.data.agents.length === 0;

  useEffect(() => {
    if (!params.requestId) return;
    let active = true;
    const run = async () => {
      try {
        const result = await client.getRequest(params.requestId!);
        if (!active) return;
        setRequest(result.request);
        setSlots(result.slots);
        setSelectedSlotId(result.request.chosenSlotId ?? result.slots[0]?.id);
        setChips(SCOPE_CHOICES.filter((choice) => result.request.scope.toLowerCase().includes(choice.toLowerCase().replace("what the photos don't show", "photos"))));
        setNote(result.request.note ?? "");
        setError(null);
      } catch (caught) {
        if (active) setError(inspectionErrorMessage(caught as Error));
      } finally {
        if (active) setLoading(false);
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, [client, params.requestId]);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/inspection-trust/agents" as never);
  };

  const openRequests = () => {
    router.push("/homes/inspection-trust/requests" as never);
  };

  const toggleChip = (choice: string) => {
    setChips((current) => (current.includes(choice) ? current.filter((item) => item !== choice) : [...current, choice]));
  };

  const ask = async () => {
    if (!params.listingId) return;
    setBusy(true);
    setError(null);
    try {
      const scopeParts = [...chips.map((chip) => chip), ...(customCheck.trim() ? [customCheck.trim()] : [])];
      const created = await client.createRequest({
        listingId: params.listingId,
        ...(params.agentId ? { agentId: params.agentId } : {}),
        scope: scopeParts.length > 0 ? scopeParts.join(", ") : "Check the apartment against the listing, with dated photos.",
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      setRequest(created);
      const loaded = await client.getRequest(created.id);
      setRequest(loaded.request);
      setSlots(loaded.slots);
      setSelectedSlotId(loaded.request.chosenSlotId ?? loaded.slots[0]?.id);
    } catch (caught) {
      const code = (caught as { code?: string }).code;
      if (code === "stale_quote" || code === "quote_expired" || code === "slot_taken") {
        setError(inspectionTrustErrorMessage(code, "The quote changed. Read it again before you confirm."));
      } else {
        setError(inspectionErrorMessage(caught as Error));
      }
    } finally {
      setBusy(false);
    }
  };

  const confirm = () => {
    if (!request) return;
    router.push({
      pathname: "/homes/inspection-trust/confirm",
      params: { requestId: request.id, ...(selectedSlotId ? { slotId: selectedSlotId } : {}) },
    } as never);
  };

  const quoteState: QuoteState = params.conflict
    ? "changed"
    : request?.status === "pending_assignment"
      ? "requested"
      : request?.quote
        ? "quote"
        : "none";

  const pill =
    quoteState === "changed"
      ? { label: "Quote changed", tone: "danger" as const }
      : quoteState === "requested"
        ? { label: "Requested", tone: "attention" as const }
        : request
          ? requestPill(request.status)
          : { label: "Quote ready", tone: "success" as const };

  const previousFee = params.conflict && params.previousFee ? Number(params.previousFee) : undefined;
  const readOnly = !!request;
  const selectedSlot = slots.find((slot) => slot.id === selectedSlotId) ?? slots[0];
  const extraScope = request
    ? SCOPE_CHOICES.reduce((scope, choice) => scope.replaceAll(choice, ""), request.scope)
        .replace(/\s*,\s*(?=,|$)/g, "")
        .replace(/^[\s,]+|[\s,]+$/g, "")
    : "";

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never" contentContainerClassName="pb-8" keyboardShouldPersistTaps="handled">
        <PageHeading
          title="Inspection"
          subtitle="Tell the agent what to check. You read the quote and choose the time before anything is booked."
          onBack={back}
        />

        {error ? (
          <View className="mb-3 mt-3 px-5">
            <FlowAlert tone="danger" message={error} onDismiss={() => setError(null)} />
          </View>
        ) : null}

        {loading ? (
          <View className="mt-6 gap-4 px-5">
            <Skeleton className="h-20 w-full rounded-lg" />
            <Skeleton className="h-44 w-full rounded-lg" />
          </View>
        ) : (
          <>
            <View className="mt-6 px-5">
              <ListingSummaryCard listingId={params.listingId ?? request?.listingId} fallbackLabel={params.listingLabel} />
            </View>

            <View className="mt-6 px-5">
              <Text variant="label" className="mb-2 font-jakarta-medium">
                What should the agent check
              </Text>
              <View className="flex-row flex-wrap gap-2">
                {SCOPE_CHOICES.map((choice) => (
                  <SelectChip
                    key={choice}
                    label={choice}
                    selected={readOnly ? request?.scope.toLowerCase().includes(choice.toLowerCase().replace("what the photos don't show", "photos")) ?? false : chips.includes(choice)}
                    onPress={() => {
                      if (!readOnly) toggleChip(choice);
                    }}
                  />
                ))}
              </View>
              <View className="mt-3">
                <Field
                  value={readOnly ? extraScope : customCheck}
                  onChangeText={setCustomCheck}
                  placeholder="What the photos don't show"
                  multiline
                  editable={!readOnly}
                />
              </View>
            </View>

            <View className="mt-5 px-5">
              <Field
                label="Anything else (optional)"
                value={readOnly ? request?.note ?? "" : note}
                onChangeText={setNote}
                placeholder="The water pressure is the main worry"
                multiline
                editable={!readOnly}
              />
            </View>

            {noAgent && !request ? (
              <View className="mt-5 px-5">
                <FlowAlert
                  tone="warn"
                  message="No agent covers this area right now. Ask Homes to find one and the request stays open until someone takes it."
                />
              </View>
            ) : null}

            {request ? (
              <View className="mt-6 px-5">
                <QuotePanel
                  quote={request.quote}
                  agentName={agentName}
                  slot={selectedSlot}
                  pill={pill}
                  previousFeeMinorUnits={quoteState === "changed" ? previousFee : undefined}
                />
                {request.quote && request.status === "awaiting_confirmation" ? (
                  <>
                    <View className="mt-2 flex-row justify-end">
                      <TextLink label={showSlots ? "Hide times" : "Choose another time"} onPress={() => setShowSlots((value) => !value)} />
                    </View>
                    {showSlots ? (
                      <View className="mt-2">
                        <SlotPicker slots={slots} selectedSlotId={selectedSlotId} onSelect={(slot) => setSelectedSlotId(slot.id)} />
                      </View>
                    ) : null}
                  </>
                ) : null}
              </View>
            ) : null}
          </>
        )}
      </ScrollView>

      <ScreenFooter showNote={false}>
        {quoteState === "requested" ? null : request?.status === "awaiting_confirmation" ? (
          <FlowButton title="Confirm inspection" onPress={confirm} />
        ) : request ? null : (
          <FlowButton
            title={noAgent ? "Ask Homes to find an agent" : "Ask for a quote"}
            loading={busy}
            onPress={() => void ask()}
          />
        )}
        <FlowButton title="See my requests" variant="secondary" onPress={openRequests} />
      </ScreenFooter>
    </View>
  );
}

export default function RequestInspectionScreen() {
  const params = useLocalSearchParams<{ listingId?: string; requestId?: string }>();
  return params.requestId ? <ExistingRequestInspectionScreen /> : <InspectionRequestComposer listingId={params.listingId} />;
}
