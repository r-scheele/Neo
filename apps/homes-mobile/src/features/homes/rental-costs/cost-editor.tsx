import { useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, View } from "react-native";
import { useRouter } from "expo-router";
import { Alert, Button, Text, Toggle } from "@/components/ui";
import { saveDetails } from "@/features/homes/listings/api";
import { formatMinorUnitsForInput } from "@/features/homes/listings/format";
import type { HomesListingDraft } from "@/features/homes/listings/types";
import { Field, NavBack } from "@/features/homes/listings-flow/components/bits";
import { RentalCostsApiError, rentalCostsApi } from "./api";
import { RentalCostBreakdownView } from "./cost-breakdown";
import type { RentalChargeInput, RentalCostExtraction, RentalCostReview, RentalCostsInput, RentalFeeType } from "./types";

function sameCharge(left: RentalChargeInput, right: RentalChargeInput) {
  return left.feeTypeId === right.feeTypeId && (left.customName ?? "").trim().toLowerCase() === (right.customName ?? "").trim().toLowerCase();
}

function mergeExtractedInput(input: RentalCostsInput, proposal: Partial<RentalCostsInput>): RentalCostsInput {
  const extracted = proposal.charges ?? [];
  return { ...input, ...proposal, charges: [...input.charges.filter(charge => !extracted.some(next => sameCharge(charge, next))), ...extracted] };
}

function chargeProposalSummary(charge: RentalChargeInput | undefined, policy: RentalFeeType | undefined): string {
  if (!charge) return "Removed from the entered costs";
  return [charge.percentage !== undefined ? `${charge.percentage || "Not yet confirmed"} of rent` : charge.amount || "Amount not yet confirmed",
    { included: "Included in Total package", separate: "Paid separately", unconfirmed: "Inclusion not yet confirmed" }[charge.inclusion],
    policy?.paymentStages.find(stage => stage.id === charge.paymentStage)?.label ?? "Payment timing not yet confirmed",
    charge.refundable === undefined ? "Refundability not yet confirmed" : charge.refundable ? "Refundable" : "Non-refundable", charge.explanation].filter(Boolean).join(". ");
}

function EnteredValues({ input, policies }: { input: RentalCostsInput; policies: RentalFeeType[] }) {
  return <View className="gap-2">
    <Text>Rent (₦): {input.rent || "Not yet confirmed"}</Text>
    <Text>Rent period: {input.rentPeriod}. Rent periods included: {input.rentPeriods}</Text>
    {input.charges.map((charge, index) => {
      const policy = policies.find(policy => policy.id === charge.feeTypeId && policy.version === charge.feePolicyVersion);
      return <Text key={index}>{charge.customName || policy?.displayName || "Previously entered charge"}: {chargeProposalSummary(charge, policy)}</Text>;
    })}
    <Text>Entered Total package (₦): {input.enteredTotalPackage || "Not yet confirmed"}</Text>
    <Text>Other mandatory charges: {input.otherChargesConfirmed ? "Checked" : "Still to confirm"}</Text>
  </View>;
}

export function RentalCostEditor({ draft, onConfirmed }: { draft: HomesListingDraft; onConfirmed: () => Promise<void> }) {
  const [policies, setPolicies] = useState<RentalFeeType[]>();
  const [reload, setReload] = useState(0);
  const [input, setInput] = useState<RentalCostsInput>({ rent: formatMinorUnitsForInput(draft.rentMinorUnits), rentPeriod: draft.rentPeriod ?? "annual", rentPeriods: draft.rentPeriodsDueUpfront || 1, charges: [], otherChargesConfirmed: false });
  const [version, setVersion] = useState(draft.version);
  const [description, setDescription] = useState("");
  const [apartmentType, setApartmentType] = useState(draft.apartmentType ?? "");
  const [areaLabel, setAreaLabel] = useState(draft.areaLabel ?? "");
  const [detailsSaved, setDetailsSaved] = useState({ apartmentType: draft.apartmentType ?? "", areaLabel: draft.areaLabel ?? "" });
  const [review, setReview] = useState<RentalCostReview>();
  const [pendingExtraction, setPendingExtraction] = useState<RentalCostExtraction>();
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const request = useRef<{ fingerprint: string; key: string } | undefined>(undefined);
  useEffect(() => { let active = true; Promise.all([rentalCostsApi.feeTypes(), rentalCostsApi.listing(draft.id)]).then(([catalogue, saved]) => {
    if (!active) return; setPolicies(catalogue.feeTypes); setVersion(saved.listingVersion);
    if (saved.input) { setInput(saved.input); setDescription(saved.input.originalDescription ?? ""); }
  }).catch(e => { if (active) setError(e.message); }); return () => { active = false; }; }, [draft.id, reload]);
  const change = (patch: Partial<RentalCostsInput>) => { setInput(current => ({ ...current, ...patch })); setReview(undefined); setChecked(false); setNotice(undefined); };
  const run = async (action: () => Promise<void>) => { if (busy) return; setBusy(true); setError(undefined); try { await action(); } catch (e) { setError(e instanceof Error ? e.message : "The costs could not be saved. Try again."); } finally { setBusy(false); } };
  const extract = () => run(async () => {
    const found = await rentalCostsApi.extract(description);
    setPendingExtraction(found); setReview(undefined); setChecked(false);
    setNotice([found.clarification?.question, found.areaLabel ? `Extracted area: ${found.areaLabel}. Confirm the public neighbourhood below.` : undefined, ...found.notices].filter(Boolean).join("\n"));
    await rentalCostsApi.draft(draft.id, version, input);
  });
  const stage = () => run(async () => {
    if (pendingExtraction) return;
    let currentVersion = version;
    if (apartmentType !== detailsSaved.apartmentType || areaLabel !== detailsSaved.areaLabel) {
      const result = await saveDetails(draft.id, { expectedVersion: currentVersion, apartmentType: apartmentType.trim(), areaLabel: areaLabel.trim() });
      currentVersion = result.draft.version; setVersion(currentVersion); setDetailsSaved({ apartmentType, areaLabel });
    }
    const fingerprint = JSON.stringify({ input, version: currentVersion });
    if (request.current?.fingerprint !== fingerprint) request.current = { fingerprint, key: `rental-costs:${Date.now()}:${Math.random().toString(36).slice(2)}` };
    await rentalCostsApi.draft(draft.id, currentVersion, input);
    let result;
    try { result = await rentalCostsApi.review(draft.id, currentVersion, input, request.current!.key); }
    catch (error) {
      if (!(error instanceof RentalCostsApiError) || error.status !== 409 || error.field !== "Review") throw error;
      request.current = { fingerprint, key: `rental-costs:${Date.now()}:${Math.random().toString(36).slice(2)}` };
      result = await rentalCostsApi.review(draft.id, currentVersion, input, request.current.key);
    }
    setReview(result.review); setChecked(false);
  });
  const confirm = () => run(async () => {
    if (!review || !checked) return;
    const result = await rentalCostsApi.confirm(draft.id, review);
    setVersion(result.review.confirmedListingVersion!); setReview(undefined); setNotice("Cost breakdown confirmed and saved.");
    await onConfirmed();
  });
  if (!policies) return <View className="gap-3"><Text>{error ?? "Loading allowed fee types…"}</Text>{error ? <Button title="Reload costs" onPress={() => { setError(undefined); setReload(current => current + 1); }} /> : null}</View>;
  return <View className="gap-5">
    {error ? <View className="gap-2"><Alert tone="danger" message={error} /><Button title="Refresh cost review" variant="secondary" disabled={busy} onPress={() => void run(async () => {
      const [catalogue, saved] = await Promise.all([rentalCostsApi.feeTypes(), rentalCostsApi.listing(draft.id)]);
      setPolicies(catalogue.feeTypes); setVersion(saved.listingVersion); setReview(undefined); setPendingExtraction(undefined); setChecked(false);
      setNotice("Current listing and fee types refreshed. Your edits are kept. Review the itemised costs again before saving.");
    })} /></View> : null}
    {notice ? <Text accessibilityLiveRegion="polite">{notice}</Text> : null}
    <Text variant="subtitle" accessibilityRole="header">Rent and Total package</Text>
    <Field label="Original listing description" value={description} onChangeText={text => { setDescription(text); setPendingExtraction(undefined); change({ originalDescription: text }); }} multiline placeholder="Paste the rent and disclosed charges" disabled={busy} />
    <Button title="Extract costs for review" variant="secondary" disabled={busy || !description.trim()} onPress={extract} />
    {pendingExtraction ? <View className="gap-4 rounded-lg border border-border p-3">
      <Text variant="subtitle">Review extracted values before applying</Text>
      <Text variant="label">Entered values</Text><EnteredValues input={input} policies={policies} />
      <Text variant="label">Description suggests</Text><EnteredValues input={mergeExtractedInput(input, pendingExtraction.input)} policies={policies} />
      {pendingExtraction.apartmentType ? <Text>Apartment type: {pendingExtraction.apartmentType}</Text> : null}
      {pendingExtraction.publicAreaLabel ? <Text>Public area: {pendingExtraction.publicAreaLabel}</Text> : null}
      <Button title="Keep entered values" variant="secondary" disabled={busy} onPress={() => { setPendingExtraction(undefined); setNotice("Your entered values are kept. The original description is preserved."); }} />
      <Button title="Use extracted values" variant="secondary" disabled={busy} onPress={() => void run(async () => {
        const next = mergeExtractedInput(input, pendingExtraction.input);
        change(next); if (pendingExtraction.apartmentType) setApartmentType(pendingExtraction.apartmentType); if (pendingExtraction.publicAreaLabel) setAreaLabel(pendingExtraction.publicAreaLabel);
        setPendingExtraction(undefined); await rentalCostsApi.draft(draft.id, version, next);
        setNotice("Extracted values applied. Every value is editable. Review the itemised calculations before confirmation.");
      })} />
    </View> : null}
    <Field label="Apartment type" value={apartmentType} onChangeText={text => { setApartmentType(text); setReview(undefined); }} disabled={busy} />
    <Field label="Public area" value={areaLabel} onChangeText={text => { setAreaLabel(text); setReview(undefined); }} helper="Use the neighbourhood. Exact streets and house numbers stay private." disabled={busy} />
    <Field label="Rent (₦)" value={input.rent} onChangeText={rent => change({ rent })} placeholder="3m" disabled={busy} />
    <Choice label="Rent period" value={input.rentPeriod} options={[{ id: "annual", label: "Annual" }, { id: "monthly", label: "Monthly" }]} onChange={rentPeriod => change({ rentPeriod: rentPeriod as RentalCostsInput["rentPeriod"] })} disabled={busy} />
    <Field label="Number of rent periods included" value={String(input.rentPeriods)} onChangeText={text => change({ rentPeriods: /^\d+$/.test(text) ? Number(text) : 0 })} keyboardType="number-pad" disabled={busy} />
    {input.charges.map((charge, index) => {
      const policy = policies.find(p => p.id === charge.feeTypeId && p.version === charge.feePolicyVersion);
      if (!policy) return <View key={index} className="gap-2"><Text tone="danger">This fee type changed. Remove it and choose an active fee type.</Text><Button title="Remove inactive charge" variant="secondary" disabled={busy} onPress={() => change({ charges: input.charges.filter((_, i) => i !== index) })} /></View>;
      const patch = (next: Partial<RentalChargeInput>) => change({ charges: input.charges.map((f, i) => i === index ? { ...f, ...next } : f) });
      return <View key={index} className="gap-3 rounded-lg border border-border p-3">
        <Text variant="subtitle">{policy.displayName}{policy.shortName ? ` (${policy.shortName})` : ""}</Text>
        {policy.customNameRequired ? <><Field label="Charge name" value={charge.customName ?? ""} onChangeText={customName => patch({ customName })} disabled={busy} /><Field label="What does this charge cover?" value={charge.explanation ?? ""} onChangeText={explanation => patch({ explanation })} multiline disabled={busy} /></> : null}
        {policy.acceptsPercentage ? <Choice label="Calculation" value={charge.percentage !== undefined ? "percentage" : "fixed"} options={[...(policy.acceptsFixed ? [{ id: "fixed", label: "Fixed amount" }] : []), { id: "percentage", label: "Percentage of rent" }]} onChange={mode => patch(mode === "percentage" ? { amount: undefined, percentage: "", calculationBase: policy.percentageBases[0] } : { percentage: undefined, calculationBase: undefined, amount: "" })} disabled={busy} /> : null}
        {charge.percentage !== undefined ? <Field label={`${policy.displayName}, percentage of rent`} value={charge.percentage} onChangeText={percentage => patch({ percentage })} placeholder="25%" disabled={busy} /> : <Field label={`${policy.displayName}, amount (₦)`} value={charge.amount ?? ""} onChangeText={amount => patch({ amount })} helper="Leave blank if not yet confirmed." disabled={busy} />}
        <Choice label={`${policy.displayName}, included or separate`} value={charge.inclusion} options={[{ id: "included", label: "Included in Total package" }, { id: "separate", label: "Paid separately" }, { id: "unconfirmed", label: "Not yet confirmed" }]} onChange={inclusion => patch({ inclusion: inclusion as RentalChargeInput["inclusion"] })} disabled={busy} />
        <Choice label="When is it due?" value={charge.paymentStage ?? "unknown"} options={[...policy.paymentStages, { id: "unknown", label: "Not yet confirmed" }]} onChange={paymentStage => patch({ paymentStage: paymentStage === "unknown" ? undefined : paymentStage })} disabled={busy} />
        <Choice label="Refundability" value={charge.refundable === undefined ? "unknown" : charge.refundable ? "yes" : "no"} options={[{ id: "yes", label: "Refundable" }, { id: "no", label: "Non-refundable" }, { id: "unknown", label: "Not yet confirmed" }]} onChange={value => patch({ refundable: value === "unknown" ? undefined : value === "yes" })} disabled={busy} />
        <Button title={`Remove ${charge.customName || policy.displayName}`} variant="secondary" disabled={busy} onPress={() => change({ charges: input.charges.filter((_, i) => i !== index) })} />
      </View>;
    })}
    <Text variant="label">Add a disclosed charge</Text>
    <View className="gap-2">{policies.map(policy => <Button key={`${policy.id}:${policy.version}`} title={`Add ${policy.displayName}`} variant="secondary" disabled={busy || (!policy.customNameRequired && input.charges.some(f => f.feeTypeId === policy.id))} onPress={() => change({ charges: [...input.charges, { feeTypeId: policy.id, feePolicyVersion: policy.version, ...(!policy.acceptsFixed && policy.acceptsPercentage ? { percentage: "", calculationBase: policy.percentageBases[0] } : { amount: "" }), inclusion: policy.normallyIncluded ? "included" : "separate", paymentStage: policy.defaultPaymentStage }] })} />)}</View>
    <View className="gap-2"><Text>I have checked whether any other mandatory charges apply.</Text><Toggle accessibilityLabel="Other mandatory charges checked" value={input.otherChargesConfirmed} onValueChange={otherChargesConfirmed => change({ otherChargesConfirmed })} disabled={busy} /></View>
    <Field label="Entered Total package (₦)" value={input.enteredTotalPackage ?? ""} onChangeText={enteredTotalPackage => change({ enteredTotalPackage })} helper="Your entered total is preserved. Only included charges belong here." disabled={busy} />
    <Button title="Save cost draft" variant="secondary" disabled={busy} onPress={() => void run(async () => { await rentalCostsApi.draft(draft.id, version, input); setNotice("Private cost draft saved. It has not been confirmed."); })} />
    <Button title="Review itemised costs" disabled={busy || Boolean(pendingExtraction)} loading={busy} onPress={stage} />
    {review ? <View className="gap-5 border-t border-border pt-4">
      {review.previousLegacy ? <View className="gap-2"><Text variant="subtitle">Previously disclosed costs, before this change</Text>{review.previousLegacy.lines.map((line, index) => <Text key={index}>{line}</Text>)}</View> : null}
      {review.previous ? <View className="gap-3"><Text variant="subtitle">Current costs, before this change</Text><RentalCostBreakdownView costs={review.previous} /></View> : null}
      <Text variant="subtitle">Proposed costs</Text><RentalCostBreakdownView costs={review.breakdown} review />
      <View className="gap-2"><Text>I reviewed the rent, every charge, calculation, refundability, payment timing and any removed charges.</Text><Toggle accessibilityLabel="I reviewed the complete itemised costs" value={checked} onValueChange={setChecked} disabled={busy} /></View>
      <Button title="Confirm this cost breakdown" loading={busy} disabled={busy || !checked || review.breakdown.errors.length > 0} onPress={confirm} />
    </View> : null}
  </View>;
}

function Choice({ label, value, options, onChange, disabled }: { label: string; value: string; options: { id: string; label: string }[]; onChange: (value: string) => void; disabled: boolean }) {
  return <View accessibilityRole="radiogroup" accessibilityLabel={label} className="gap-2"><Text variant="label">{label}</Text>{options.map(option => <Button key={option.id} title={`${option.id === value ? "Selected: " : ""}${option.label}`} variant={option.id === value ? "primary" : "secondary"} disabled={disabled} accessibilityLabel={`${label}, ${option.label}${option.id === value ? ", selected" : ""}`} onPress={() => onChange(option.id)} />)}</View>;
}

export function RentalCostSetup({ draft, refresh, back }: { draft: HomesListingDraft; refresh: () => Promise<void>; back: () => void }) {
  const router = useRouter();
  return <KeyboardAvoidingView className="flex-1 bg-surface" behavior={Platform.OS === "ios" ? "padding" : "height"}>
    <NavBack onPress={back} />
    <ScrollView contentContainerClassName="gap-5 px-5 pb-24" keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets>
      <RentalCostEditor key={draft.id} draft={draft} onConfirmed={refresh} />
      <Button title="Continue listing setup" variant="secondary" onPress={() => router.push(`/homes/listings/draft?listing=${draft.id}` as never)} />
    </ScrollView>
  </KeyboardAvoidingView>;
}
