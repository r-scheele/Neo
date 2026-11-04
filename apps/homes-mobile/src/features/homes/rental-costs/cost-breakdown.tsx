import { useEffect, useState } from "react";
import { View } from "react-native";
import { Button, Text } from "@/components/ui";
import { formatNaira } from "@/features/homes/listings/format";
import { rentalCostsApi } from "./api";
import type { MoverThankYouDisplay, RentalCharge, RentalCostBreakdown } from "./types";

function CostLine({ label, amount, detail }: { label: string; amount?: number; detail?: string }) {
  const value = amount === undefined ? "Not yet confirmed" : formatNaira(amount);
  return <View accessible accessibilityLabel={`${label}. ${detail ?? ""}. ${value}`} className="gap-1 border-b border-border py-3">
    <View className="flex-row flex-wrap items-start justify-between gap-2">
      <Text variant="body" className="min-w-0 flex-1">{label}</Text>
      <Text variant="label" className="shrink-0 text-right">{value}</Text>
    </View>
    {detail ? <Text variant="footnote" tone="muted">{detail}</Text> : null}
  </View>;
}
function Charge({ charge }: { charge: RentalCharge }) {
  const calculation = charge.percentageBasisPoints !== undefined ? `${charge.percentageBasisPoints / 100}% of ${formatNaira(charge.calculationBaseMinorUnits)}` : undefined;
  const state = charge.inclusion === "included" ? "Included in Total package" : charge.inclusion === "separate" ? "Paid separately" : "Not yet confirmed";
  const refund = charge.refundable === undefined ? "Refundability not yet confirmed" : charge.refundable ? "Refundable" : "Non-refundable";
  return <CostLine label={charge.label} amount={charge.amountMinorUnits} detail={[calculation, state, charge.paymentTiming ?? "Payment timing not yet confirmed", refund, charge.explanation].filter(Boolean).join(". ")} />;
}
export function RentalCostBreakdownView({ costs, thankYou, review = false }: { costs: RentalCostBreakdown; thankYou?: MoverThankYouDisplay; review?: boolean }) {
  return <View className="gap-4">
    <View className="gap-1">
      <Text variant="subtitle" accessibilityRole="header">{costs.complete ? "Total package" : "Total package not confirmed"}</Text>
      {costs.complete ? <Text variant="title">{formatNaira(costs.totalPackageMinorUnits)}</Text> : <Text tone="muted">Known included charges: {formatNaira(costs.calculatedTotalPackageMinorUnits)}</Text>}
    </View>
    <View>
      <Text variant="label" accessibilityRole="header">Includes</Text>
      <CostLine label="Rent" amount={costs.rentTotalMinorUnits} detail={`${costs.rentPeriods} ${costs.rentPeriod === "annual" ? "year" : "month"}${costs.rentPeriods === 1 ? "" : "s"}. Included in Total package.`} />
      {costs.charges.filter(f => f.inclusion === "included").map(f => <Charge key={`${f.feeTypeId}:${f.label}`} charge={f} />)}
    </View>
    {costs.charges.some(f => f.inclusion === "separate") ? <View className="rounded-lg border border-border p-3">
      <Text variant="label" accessibilityRole="header">Paid separately</Text>
      {costs.charges.filter(f => f.inclusion === "separate").map(f => <Charge key={`${f.feeTypeId}:${f.label}`} charge={f} />)}
    </View> : null}
    {costs.unknowns.length ? <View className="gap-2 rounded-lg bg-surface-muted p-3">
      <Text variant="label" accessibilityRole="header">Still to confirm</Text>
      {costs.charges.filter(f => f.inclusion === "unconfirmed").map(f => <Charge key={`${f.feeTypeId}:${f.label}`} charge={f} />)}
      {costs.unknowns.map(item => <Text key={item} variant="footnote">{item}</Text>)}
    </View> : null}
    {review ? <View className="gap-2">
      <CostLine label="Calculated Total package" amount={costs.calculatedTotalPackageMinorUnits} />
      <CostLine label="Entered Total package" amount={costs.enteredTotalPackageMinorUnits} />
      {costs.enteredTotalPackageMinorUnits !== undefined && costs.enteredTotalPackageMinorUnits !== costs.calculatedTotalPackageMinorUnits ? <Text tone="danger">Difference: {formatNaira(Math.abs(costs.enteredTotalPackageMinorUnits - costs.calculatedTotalPackageMinorUnits))}. Check each included line above and the charges paid separately.</Text> : null}
      {costs.enteredTotalPackageMinorUnits !== undefined && costs.enteredTotalPackageMinorUnits !== costs.calculatedTotalPackageMinorUnits ? costs.charges.filter(f => f.amountMinorUnits !== undefined
        && f.amountMinorUnits === Math.abs(costs.enteredTotalPackageMinorUnits! - costs.calculatedTotalPackageMinorUnits)
        && f.inclusion === (costs.enteredTotalPackageMinorUnits! > costs.calculatedTotalPackageMinorUnits ? "separate" : "included"))
        .map(f => <Text key={`difference:${f.feeTypeId}:${f.label}`} tone="danger">The difference matches {f.label}, {formatNaira(f.amountMinorUnits)}, currently {f.inclusion === "included" ? "included in Total package" : "paid separately"}. Review this line and your entered total.</Text>) : null}
      {costs.errors.map(error => <Text key={error.field} accessibilityRole="alert" tone="danger">{error.message}</Text>)}
    </View> : null}
    {thankYou && thankYou.outsideTotalPackage === true ? <View className="gap-2 rounded-lg border border-border p-3">
      <Text variant="label" accessibilityRole="header">Paid separately after successful handover</Text>
      <CostLine label="Outgoing occupant thank-you" amount={thankYou.paymentAmountMinorUnits} detail={`${thankYou.disclosure.recipient}. ${thankYou.disclosure.due}. ${thankYou.explanation}`} />
      <Text>No Neo agent fee applies to this mover-listed apartment.</Text>
      <Text variant="footnote">{thankYou.disclosure.ifNoHandover}</Text>
      <Text variant="footnote">{thankYou.disclosure.thirdPartyFeesNotice}</Text>
    </View> : null}
  </View>;
}

export function ListingCosts({ listingId, staff = false }: { listingId: string; staff?: boolean }) {
  const [state, setState] = useState<{ costs?: RentalCostBreakdown | null; error?: string }>({});
  const load = () => { setState({}); (staff ? rentalCostsApi.staff(listingId) : rentalCostsApi.listing(listingId)).then(r => setState({ costs: r.costs })).catch(e => setState({ error: e.message })); };
  useEffect(() => { let active = true; (staff ? rentalCostsApi.staff(listingId) : rentalCostsApi.listing(listingId)).then(r => { if (active) setState({ costs: r.costs }); }).catch(e => { if (active) setState({ error: e.message }); }); return () => { active = false; }; }, [listingId, staff]);
  if (state.error) return <View className="gap-2"><Text tone="danger">{state.error}</Text><Button title="Retry costs" variant="secondary" onPress={load} /></View>;
  if (state.costs === undefined) return <Text tone="muted">Loading cost breakdown…</Text>;
  if (!state.costs) return <Text>Total package not confirmed. The lister must review the structured costs.</Text>;
  return <RentalCostBreakdownView costs={state.costs} review />;
}

