import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useMemo, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, View } from "react-native";

import { Icon, Spinner, Skeleton, Text } from "@/components/ui";
import { canSubmitHomesReport } from "@/features/homes/privacy-notifications/report-state";
import { useHomesMyReports, useHomesReportReasons } from "@/features/homes/privacy-notifications/hooks";
import { homesApartmentDetail } from "@/features/homes/maps-details";
import { searchAgentApi } from "@/features/homes/search-agent/api";
import type { MatchExplanationData } from "@/features/homes/search-agent/cards";
import {
  BottomBar,
  Button,
  EmptyPanel,
  Field,
  HandoffChip,
  NavBack,
  Notice,
  PageHeading,
  PrivacyRow,
  RadioRow,
  RowGroup,
  SectionHeading,
  Sheet,
} from "@/features/homes/privacy-flow/ui";

/** Report an apartment: a reason, what happened, and the evidence that helps staff. */
export default function HomesReportScreen() {
  const router = useRouter();
  const { listingId } = useLocalSearchParams<{ listingId?: string }>();
  const reasons = useHomesReportReasons();
  const reports = useHomesMyReports();

  const [reasonCode, setReasonCode] = useState<string | null>(null);
  const [details, setDetails] = useState("");
  const [evidenceKind, setEvidenceKind] = useState<string | null>(null);
  const [evidenceNote, setEvidenceNote] = useState("");
  const [sent, setSent] = useState(false);
  const [options, setOptions] = useState<{ matchId: string; label: string }[] | undefined>(undefined);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [optionsError, setOptionsError] = useState<string>();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [chosen, setChosen] = useState<{ listingId: string; label: string } | undefined>(undefined);
  const [chosenMatchId, setChosenMatchId] = useState<string>();
  const [resolving, setResolving] = useState(false);
  const targetListingId = listingId ?? chosen?.listingId;
  const apartmentLabel = chosen?.label ?? (listingId ? "The apartment you opened" : "Choose an apartment");

  const loadOptions = useCallback(async () => {
    setOptionsLoading(true);
    try {
      const screen = await searchAgentApi.listMatches();
      const next = (screen?.cards ?? [])
        .filter((card) => card.type === "match_explanation_card")
        .map((card) => {
          const data = card.data as unknown as MatchExplanationData;
          return { matchId: data.matchId, label: `${data.apartmentType} · ${data.areaLabel}` };
        });
      setOptions(next);
      setOptionsError(undefined);
    } catch (failure) {
      setOptionsError(failure instanceof Error && failure.message ? failure.message : "Neo could not load your matches.");
    } finally {
      setOptionsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (listingId) return;
    let active = true;
    Promise.resolve().then(() => {
      if (active) void loadOptions();
    });
    return () => {
      active = false;
    };
  }, [listingId, loadOptions]);

  const reason = useMemo(
    () => reasons.data?.reasons.find((option) => option.reasonCode === reasonCode) ?? null,
    [reasons.data, reasonCode],
  );
  const canSubmit = canSubmitHomesReport({ listingId: targetListingId, reason, evidenceKind, evidenceNote });
  const evidenceMissing = !!reason?.requiresEvidence && !evidenceKind;
  const back = () => (router.canGoBack() ? router.back() : router.replace("/homes/privacy-notifications"));

  const chooseMatch = async (option: { matchId: string; label: string }) => {
    setResolving(true);
    setOptionsError(undefined);
    try {
      const { apartment } = await homesApartmentDetail(option.matchId);
      setChosen({ listingId: apartment.listingId, label: `${apartment.apartmentType} · ${apartment.areaLabel}` });
      setChosenMatchId(option.matchId);
      setPickerOpen(false);
    } catch (failure) {
      setOptionsError(failure instanceof Error && failure.message ? failure.message : "Neo could not open that apartment.");
    } finally {
      setResolving(false);
    }
  };

  const submit = async () => {
    if (!reason || !targetListingId || !canSubmit) return;
    const report = await reports.report({
      listingId: targetListingId,
      reasonCode: reason.reasonCode,
      ...(details.trim() ? { details: details.trim() } : {}),
      ...(evidenceKind ? { evidence: [{ kind: evidenceKind, note: evidenceNote.trim() }] } : {}),
    });
    if (report) {
      setSent(true);
      setDetails("");
      setEvidenceNote("");
      setReasonCode(null);
      setEvidenceKind(null);
    }
  };

  return (
    <View className="flex-1 bg-surface">
      <StatusBar style="dark" />
      <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView className="flex-1" contentContainerClassName="gap-6 px-5 pt-2 pb-10" keyboardShouldPersistTaps="handled">
          <View className="flex-row">
            <NavBack onPress={back} />
          </View>

          {reports.actionError ? <Notice tone="danger" message={reports.actionError} /> : null}

          {sent ? (
            <View className="mt-20">
              <EmptyPanel
                icon="success"
                title="Your report was sent."
                message="The Homes team reads every report and records the outcome."
                action={{ title: "Your Homes", onPress: () => router.replace("/homes/privacy-notifications" as never) }}
              />
            </View>
          ) : (
            <>
              <PageHeading title="Report an apartment" />

              <View className="gap-2">
                <Text variant="label">Apartment</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={apartmentLabel}
                  disabled={!!listingId}
                  onPress={() => setPickerOpen(true)}
                  className="h-14 flex-row items-center justify-between rounded-md border border-border bg-surface px-4 active:opacity-80"
                >
                  <Text tone={targetListingId ? "ink" : "muted"}>{apartmentLabel}</Text>
                  {listingId ? null : <Icon name="chevronDown" size={20} tone="subtle" />}
                </Pressable>
                {optionsError ? (
                  <Notice
                    tone="danger"
                    message={optionsError}
                    action={{ label: "Try again", onPress: () => { setPickerOpen(true); void loadOptions(); } }}
                  />
                ) : null}
              </View>

              <View className="gap-3">
                <Text variant="label">Reason</Text>
                {reasons.loading ? (
                  <RowGroup>
                    {[0, 1, 2, 3, 4].map((index) => (
                      <View key={index} className={`flex-row items-center gap-3 px-4 py-3 ${index > 0 ? "border-t border-border" : ""}`}>
                        <Skeleton className="size-6 rounded-full" />
                        <Skeleton className="h-3.5 w-2/5 rounded-sm" />
                      </View>
                    ))}
                  </RowGroup>
                ) : reasons.error ? (
                  <Notice
                    tone="danger"
                    message="Neo is not reachable right now. Please try again."
                    action={{ label: "Try again", onPress: () => void reasons.refresh() }}
                  />
                ) : (reasons.data?.reasons ?? []).length === 0 ? (
                  <EmptyPanel icon="policy" title="No reasons are available yet." />
                ) : (
                  <RowGroup>
                    {(reasons.data?.reasons ?? []).map((option, index) => (
                      <RadioRow
                        key={option.reasonCode}
                        first={index === 0}
                        label={option.label}
                        selected={option.reasonCode === reasonCode}
                        onPress={() => {
                          setReasonCode(option.reasonCode);
                          setEvidenceKind(null);
                          setEvidenceNote("");
                        }}
                      />
                    ))}
                  </RowGroup>
                )}
                {reason ? (
                  <Text variant="footnote" tone="muted">
                    {reason.guidance}
                  </Text>
                ) : null}
              </View>

              <View className="gap-2">
                <Text variant="label">What happened</Text>
                <Field
                  value={details}
                  onChangeText={setDetails}
                  placeholder="Tell us what you were told and what you saw"
                  multiline
                  disabled={reports.submitting}
                  maxLength={1000}
                />
              </View>

              {reason && reason.evidenceKinds.length > 0 ? (
                <View className="gap-3">
                  <Text variant="label">{reason.requiresEvidence ? "Evidence" : "Evidence (optional)"}</Text>
                  <View className="flex-row flex-wrap gap-2">
                    {reason.evidenceKinds.map((kind) => (
                      <HandoffChip
                        key={kind}
                        label={kind === "text" ? "Written detail" : kind === "screenshot" ? "Screenshot" : kind === "link" ? "Link" : kind}
                        selected={kind === evidenceKind}
                        onPress={() => {
                          setEvidenceKind(evidenceKind === kind ? null : kind);
                        }}
                      />
                    ))}
                  </View>
                  {evidenceKind ? (
                    <Field
                      value={evidenceNote}
                      onChangeText={setEvidenceNote}
                      placeholder="What the evidence shows"
                      multiline
                      disabled={reports.submitting}
                      maxLength={1000}
                    />
                  ) : null}
                  {evidenceMissing ? (
                    <Text variant="footnote" tone="danger">
                      This reason needs evidence before it can be sent.
                    </Text>
                  ) : null}
                  <Text variant="footnote" tone="muted">
                    {reason.requiresEvidence
                      ? "This reason needs evidence before it can be sent."
                      : "Optional, but it helps staff check quickly."}
                  </Text>
                </View>
              ) : null}

              {reports.data && reports.data.reports.length > 0 ? (
                <View className="gap-3">
                  <SectionHeading title="Reports you sent" />
                  <RowGroup>
                    {reports.data.reports.map((report, index) => (
                      <PrivacyRow
                        key={report.id}
                        first={index === 0}
                        icon="clipboard"
                        title={report.reason.replaceAll("_", " ")}
                        subtitle={`${report.status} · ${new Date(report.createdAt).toLocaleDateString()}`}
                      />
                    ))}
                  </RowGroup>
                </View>
              ) : null}
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>

      {pickerOpen ? (
        <Sheet onScrimPress={() => setPickerOpen(false)}>
          <Text variant="title" accessibilityRole="header">Choose an apartment</Text>
          {optionsError && !optionsLoading && !resolving ? (
            <Notice tone="danger" message={optionsError} className="mt-4" />
          ) : null}
          {optionsLoading ? (
            <View className="items-center py-8">
              <Spinner accessibilityLabel="Loading your matches" />
            </View>
          ) : resolving ? (
            <View className="items-center py-8">
              <Spinner accessibilityLabel="Opening that apartment" />
            </View>
          ) : options && options.length > 0 ? (
            <View className="mt-4 overflow-hidden rounded-lg border border-border bg-surface">
              {options.map((option, index) => (
                <RadioRow
                  key={option.matchId}
                  first={index === 0}
                  label={option.label}
                  selected={chosenMatchId === option.matchId}
                  disabled={resolving}
                  onPress={() => void chooseMatch(option)}
                />
              ))}
            </View>
          ) : (
            <Text tone="muted" className="mt-4">
              No apartments are waiting in your matches yet.
            </Text>
          )}
          <View className="mt-6">
            <Button title="Not now" variant="secondary" onPress={() => setPickerOpen(false)} />
          </View>
        </Sheet>
      ) : null}

      {!sent ? (
        <BottomBar>
          <View className="gap-3">
            <Button title="Send report" loading={reports.submitting} disabled={!canSubmit || reports.submitting} onPress={() => void submit()} />
            <Text variant="footnote" tone="muted" className="text-center">
              Your report is private. The lister is not told who reported them.
            </Text>
          </View>
        </BottomBar>
      ) : null}
    </View>
  );
}
