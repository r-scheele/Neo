import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useState } from "react";
import { ScrollView, View } from "react-native";

import { Icon, Skeleton, Text } from "@/components/ui";
import { inspectionErrorMessage } from "@/features/homes/inspection-trust/hooks";
import { inspectionTrustErrorMessage } from "@/features/homes/inspection-trust/client";
import { useInspectionTrust } from "@/features/homes/inspection-trust/provider";
import type { InspectionRequest, InspectionSlot } from "@/features/homes/inspection-trust/types";
import {
  ErrorBanner,
  FlowAlert,
  FlowButton,
  FlowSheet,
  PageHeading,
  SummaryRows,
  ScreenFooter,
  dateTimeLabel,
  naira,
} from "@/features/homes/trust-flow";
import { ListingSummaryCard, QuotePanel, SCOPE_CHOICES } from "@/features/homes/trust-flow/inspection-ui";

type SheetState = "ready" | "confirming" | "payment-unavailable" | "quote-changed" | "confirmed";

/** The explicit confirmation sheet for one inspection booking. */
export default function ConfirmInspectionScreen() {
  const params = useLocalSearchParams<{ requestId?: string; slotId?: string }>();
  const router = useRouter();
  const client = useInspectionTrust();

  const [request, setRequest] = useState<InspectionRequest | null>(null);
  const [slots, setSlots] = useState<InspectionSlot[]>([]);
  const [selectedSlotId, setSelectedSlotId] = useState<string | undefined>(params.slotId);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState<SheetState>("ready");
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [previousFee, setPreviousFee] = useState<number | undefined>(undefined);

  const load = useCallback(async () => {
    if (!params.requestId) return;
    try {
      const result = await client.getRequest(params.requestId);
      setRequest(result.request);
      setSlots(result.slots);
      setSelectedSlotId((current) => current ?? result.request.chosenSlotId ?? result.slots[0]?.id);
      setError(null);
    } catch (caught) {
      setError(inspectionErrorMessage(caught as Error));
    } finally {
      setLoading(false);
    }
  }, [client, params.requestId]);

  useEffect(() => {
    if (!params.requestId) return;
    let active = true;
    const run = async () => {
      await load();
      if (!active) return;
    };
    void run();
    return () => {
      active = false;
    };
  }, [load, params.requestId]);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/homes/inspection-trust" as never);
  };

  const openRequests = () => {
    router.replace("/homes/inspection-trust/requests" as never);
  };

  const quote = request?.quote;
  const selectedSlot = slots.find((slot) => slot.id === selectedSlotId) ?? slots[0];

  const confirm = async () => {
    if (!request || !quote || !selectedSlot) return;
    setSheet("confirming");
    setSheetError(null);
    try {
      await client.confirm({ requestId: request.id, slotId: selectedSlot.id, expectedQuoteVersion: quote.quoteVersion });
      setSheet("confirmed");
    } catch (caught) {
      const code = (caught as { code?: string }).code ?? "";
      if (code === "stale_quote" || code === "quote_expired" || code === "slot_taken") {
        setPreviousFee(quote.feeMinorUnits);
        setSheetError(inspectionTrustErrorMessage(code, "The quote changed. Read it again before you confirm."));
        setSheet("quote-changed");
        await load();
      } else if (code.includes("payment")) {
        setSheet("payment-unavailable");
      } else {
        setSheetError(inspectionErrorMessage(caught as Error));
        setSheet("ready");
      }
    }
  };

  const closeSheet = () => {
    router.back();
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <ScrollView className="flex-1" contentInsetAdjustmentBehavior="never" contentContainerClassName="pb-8">
        <PageHeading
          title="Inspection"
          subtitle="Tell the agent what to check. You read the quote and choose the time before anything is booked."
          onBack={back}
        />

        {error ? (
          <View className="mt-3 px-5">
            <ErrorBanner message={error} onRetry={() => void load()} />
          </View>
        ) : null}

        {loading ? (
          <View className="mt-6 gap-4 px-5">
            <Skeleton className="h-20 w-full rounded-lg" />
            <Skeleton className="h-44 w-full rounded-lg" />
          </View>
        ) : request ? (
          <>
            <View className="mt-6 px-5">
              <ListingSummaryCard listingId={request.listingId} />
            </View>
            <View className="mt-6 px-5">
              <Text variant="label" className="mb-2 font-jakarta-medium">
                What should the agent check
              </Text>
              <View className="flex-row flex-wrap gap-2">
                {SCOPE_CHOICES.map((choice) => (
                  <View key={choice} className="h-11 flex-row items-center gap-1.5 rounded-sm border border-border bg-surface px-3.5">
                    <Text variant="label">{choice}</Text>
                  </View>
                ))}
              </View>
              <View className="mt-3">
                <QuotePanel
                  quote={quote}
                  agentName={undefined}
                  slot={selectedSlot}
                  pill={{ label: request.status === "pending_assignment" ? "Requested" : "Quote ready", tone: request.status === "pending_assignment" ? "attention" : "success" }}
                  previousFeeMinorUnits={sheet === "quote-changed" ? previousFee : undefined}
                />
              </View>
            </View>
          </>
        ) : null}
      </ScrollView>

      <ScreenFooter showNote={false}>
        <FlowButton title="See my requests" variant="secondary" onPress={openRequests} />
      </ScreenFooter>

      <FlowSheet
        visible={!loading && !!request && sheet !== "confirmed"}
        title={sheet === "payment-unavailable" ? "Payment unavailable" : sheet === "quote-changed" ? "Quote changed" : "Confirm inspection"}
        onClose={() => {
          if (sheet !== "confirming") closeSheet();
        }}
      >
        {sheetError ? (
          <View className="mt-3">
            <FlowAlert tone="danger" message={sheetError} onDismiss={() => setSheetError(null)} />
          </View>
        ) : null}
        {sheet === "payment-unavailable" ? (
          <View className="mt-3">
            <FlowAlert tone="danger" title="Payment unavailable" message="No payment was taken." />
          </View>
        ) : null}

        <View className="mt-4">
          <SummaryRows
            rows={[
              { label: "Fee", value: quote ? naira(quote.feeMinorUnits) : "—" },
              { label: "Date and time", value: selectedSlot ? dateTimeLabel(selectedSlot.startsAt) : "—" },
            ]}
          />
        </View>

        <View className="mt-4">
          <Text variant="label" className="font-jakarta-semibold">
            Included
          </Text>
          <View className="mt-2 gap-2">
            {["Dated photos", "Condition notes", "Seller-present visit"].map((item) => (
              <View key={item} className="flex-row items-center gap-2.5">
                <Icon name="check" size={16} tone="success" />
                <Text variant="body">{item}</Text>
              </View>
            ))}
          </View>
        </View>

        <View className="mb-2 mt-5 gap-3">
          <FlowButton
            title="Confirm inspection"
            loading={sheet === "confirming"}
            onPress={() => void confirm()}
          />
          <FlowButton title="Not now" variant="secondary" disabled={sheet === "confirming"} onPress={closeSheet} />
        </View>
        <Text variant="caption" tone="muted" className="mb-2 text-center">
          You can dispute the report within 48 hours.
        </Text>
      </FlowSheet>

      <FlowSheet visible={sheet === "confirmed"} onClose={openRequests}>
        <View className="items-center pb-1 pt-2">
          <View className="size-14 items-center justify-center rounded-md bg-lavender-soft">
            <Icon name="calendar" size={28} tone="accent" />
          </View>
          <Text variant="title" accessibilityRole="header" className="mt-4">
            Visit scheduled
          </Text>
          <Text variant="caption" tone="muted" className="mt-2">
            {selectedSlot ? dateTimeLabel(selectedSlot.startsAt) : "—"}
          </Text>
        </View>
        <View className="mt-5">
          <ListingSummaryCard listingId={request?.listingId} />
        </View>
        <View className="mb-2 mt-5 gap-3">
          <FlowButton title="See my requests" variant="secondary" onPress={openRequests} />
        </View>
        <Text variant="caption" tone="muted" className="mb-2 text-center">
          You can dispute the report within 48 hours.
        </Text>
      </FlowSheet>
    </View>
  );
}
