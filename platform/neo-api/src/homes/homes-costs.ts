import type { AppDatabase } from "../shared/db";
import type { RentalCostBreakdown } from "./homes-rental-costs";

export function rentalBudgetLimits(input: { maxRentMinorUnits?: number; maxUpfrontMinorUnits?: number; feeTreatment?: "rent_only" | "rent_plus_disclosed_fees" }) {
  return {
    packageMaximum: input.maxUpfrontMinorUnits ?? (input.feeTreatment === "rent_plus_disclosed_fees" ? input.maxRentMinorUnits : undefined),
    rentMaximum: input.feeTreatment === "rent_plus_disclosed_fees" ? undefined : input.maxRentMinorUnits,
  };
}

export type HomesCostFee = {
  label: string;
  amountMinorUnits: number;
  cadence: "one_time" | "monthly" | "annual" | "unknown";
  dueTiming: "upfront" | "later" | "unknown";
  refundable?: boolean;
  periodsDueUpfront?: number;
  sourceEventId: string;
};

/** Fees of several listings in one read, each list in the order the lister added them. */
export async function readHomesCostFees(db: AppDatabase, tenantId: string, listingIds: string[]): Promise<Map<string, HomesCostFee[]>> {
  const result = new Map<string, HomesCostFee[]>();
  if (!listingIds.length) return result;
  const rows = await db.query<{ listing_id: string; label: string; amount_minor_units: string | number; cadence: HomesCostFee["cadence"]; due_timing: HomesCostFee["dueTiming"]; refundable: boolean | null; upfront_periods: number | null; source_event_id: string }>(
    "SELECT listing_id, label, amount_minor_units, cadence, due_timing, refundable, upfront_periods, source_event_id FROM homes_listing_fees WHERE listing_id = ANY($1::text[]) AND tenant_id = $2 ORDER BY created_at, id",
    [[...new Set(listingIds)], tenantId]);
  for (const fee of rows) {
    const fees = result.get(fee.listing_id) ?? [];
    fees.push({ label: fee.label, amountMinorUnits: Number(fee.amount_minor_units), cadence: fee.cadence, dueTiming: fee.due_timing,
      refundable: fee.refundable ?? undefined, periodsDueUpfront: fee.upfront_periods ?? undefined, sourceEventId: fee.source_event_id });
    result.set(fee.listing_id, fees);
  }
  return result;
}

export function homesCostBreakdown(
  listing: { rentMinorUnits?: number; rentPeriod?: "monthly" | "annual"; rentPeriodsDueUpfront?: number; feesConfirmed: boolean; rentalCosts?: RentalCostBreakdown },
  fees: HomesCostFee[],
): { knownUpfrontMinorUnits: number; complete: boolean; lines: string[]; unknowns: string[]; annualRentPlusFeesMinorUnits?: number; rentUpfront?: { amountMinorUnits: number; periods: number; period: 'monthly' | 'annual' }; fees: HomesCostFee[]; rentalCosts?: RentalCostBreakdown } {
  if (listing.rentalCosts) {
    const cost = publicRentalCostBreakdown(listing.rentalCosts);
    return { knownUpfrontMinorUnits: cost.calculatedTotalPackageMinorUnits, complete: cost.complete, lines: rentalCostLines(cost), unknowns: cost.unknowns,
      ...(cost.complete ? { annualRentPlusFeesMinorUnits: cost.totalPackageMinorUnits } : {}),
      rentUpfront: { amountMinorUnits: cost.rentTotalMinorUnits, periods: cost.rentPeriods, period: cost.rentPeriod }, fees: [], rentalCosts: cost };
  }
  const lines: string[] = ["Costs are supplier-reported:"];
  const unknowns: string[] = [];
  let knownUpfrontMinorUnits = 0;
  if (listing.rentMinorUnits && listing.rentPeriod && listing.rentPeriodsDueUpfront) {
    const rentDue = listing.rentMinorUnits * listing.rentPeriodsDueUpfront;
    if (!Number.isSafeInteger(rentDue)) throw new Error("Homes included rent exceeds safe minor units.");
    knownUpfrontMinorUnits = rentDue;
    lines.push(`Rent: ${formatNaira(rentDue)} (${listing.rentPeriodsDueUpfront} ${listing.rentPeriod === "monthly" ? "month" : "year"}${listing.rentPeriodsDueUpfront === 1 ? "" : "s"})`);
  } else { unknowns.push("rent payment period"); lines.push("Rent: not yet confirmed"); }
  for (const fee of fees) {
    if (!Number.isSafeInteger(fee.amountMinorUnits) || fee.amountMinorUnits < 0) throw new Error("Homes fee exceeds safe minor units.");
    const refund = fee.refundable === undefined ? "refundability unknown" : fee.refundable ? "refundable" : "non-refundable";
    lines.push(`${fee.label}: ${formatNaira(fee.amountMinorUnits)} (${fee.cadence.replace("_", " ")}, ${fee.dueTiming === "upfront" ? "included in Total package" : fee.dueTiming === "later" ? "paid separately, due later" : "payment timing not yet confirmed"}, ${refund}${fee.dueTiming === "upfront" && fee.cadence !== "one_time" ? `, payment periods ${fee.periodsDueUpfront || "not yet confirmed"}` : ""})`);
    if (fee.dueTiming === "upfront") {
      const periods = fee.cadence === "one_time" ? 1 : fee.periodsDueUpfront;
      if (periods === undefined || periods === 0 || fee.cadence === "unknown") unknowns.push(`${fee.label} payment periods`);
      else knownUpfrontMinorUnits += fee.amountMinorUnits * periods;
      if (!Number.isSafeInteger(knownUpfrontMinorUnits)) throw new Error("Homes Total package exceeds safe minor units.");
    } else if (fee.dueTiming === "unknown") unknowns.push(`${fee.label} due time`);
    if (fee.cadence === "unknown") unknowns.push(`${fee.label} cadence`);
  }
  if (!listing.feesConfirmed) { unknowns.push("other mandatory fees"); lines.push("Other mandatory fees: unconfirmed"); }
  const annual = listing.rentMinorUnits && listing.rentPeriod && listing.feesConfirmed && fees.every((fee) => fee.cadence !== "unknown")
    ? listing.rentMinorUnits * (listing.rentPeriod === "monthly" ? 12 : 1) + fees.reduce((sum, fee) => sum + fee.amountMinorUnits * (fee.cadence === "monthly" ? 12 : 1), 0) : undefined;
  if (annual !== undefined && !Number.isSafeInteger(annual)) throw new Error("Homes annual costs exceed safe minor units.");
  return { knownUpfrontMinorUnits, complete: unknowns.length === 0, lines, unknowns, fees, ...(listing.rentMinorUnits && listing.rentPeriod && listing.rentPeriodsDueUpfront ? { rentUpfront: { amountMinorUnits: listing.rentMinorUnits * listing.rentPeriodsDueUpfront, periods: listing.rentPeriodsDueUpfront, period: listing.rentPeriod } } : {}), ...(annual !== undefined ? { annualRentPlusFeesMinorUnits: annual } : {}) };
}

export function homesCostDescription(cost: ReturnType<typeof homesCostBreakdown>, full = true): string {
  if (cost.rentalCosts) return rentalCostLines(cost.rentalCosts, full).join(full ? "\n\n" : " ");
  const rent = cost.rentUpfront;
  const lines = [rent ? `Rent is ${formatNaira(rent.amountMinorUnits)} for ${rent.periods} ${rent.period === 'monthly' ? 'month' : 'year'}${rent.periods === 1 ? '' : 's'}.` : "Rent payment period is not yet confirmed."];
  if (full) for (const fee of cost.fees) {
    const cadence = fee.cadence === 'one_time' ? 'a one-time charge' : fee.cadence === 'monthly' ? 'charged each month' : fee.cadence === 'annual' ? 'charged each year' : "charged on a schedule the supplier hasn't confirmed";
    const due = fee.dueTiming === 'upfront' ? 'included in Total package' : fee.dueTiming === 'later' ? 'paid separately, due later' : 'payment timing not yet confirmed';
    const refund = fee.refundable === undefined ? "We don't yet know if it's refundable." : fee.refundable ? "It's refundable." : "It isn't refundable.";
    lines.push(`${fee.label}: ${formatNaira(fee.amountMinorUnits)}. ${cadence}; ${due}. ${refund}${fee.dueTiming === 'upfront' && fee.cadence !== 'one_time' ? fee.periodsDueUpfront ? ` Payment covers ${fee.periodsDueUpfront} periods.` : ' Payment periods are not yet confirmed.' : ''}`);
  }
  lines.push(cost.complete ? `Total package: ${formatNaira(cost.knownUpfrontMinorUnits)}.` : `Total package not confirmed. Known charges: ${formatNaira(cost.knownUpfrontMinorUnits)}. Lister to confirm: ${cost.unknowns.join(', ')}.`);
  return lines.join(full ? '\n\n' : ' ');
}

export function rentalCostLines(cost: RentalCostBreakdown, full = true): string[] {
  const lines = [cost.complete ? `Total package: ${formatNaira(cost.totalPackageMinorUnits!)}` : "Total package not confirmed", `Rent: ${formatNaira(cost.rentTotalMinorUnits)} (${cost.rentPeriods} ${cost.rentPeriod === "annual" ? "year" : "month"}${cost.rentPeriods === 1 ? "" : "s"})`];
  if (full) for (const charge of cost.charges) {
    const calculation = charge.percentageBasisPoints !== undefined ? `, ${charge.percentageBasisPoints / 100}% of ${formatNaira(charge.calculationBaseMinorUnits!)}` : "";
    const state = charge.inclusion === "included" ? "included in Total package" : charge.inclusion === "separate" ? "paid separately" : "inclusion not yet confirmed";
    const refund = charge.refundable === undefined ? "refundability not yet confirmed" : charge.refundable ? "refundable" : "non-refundable";
    lines.push(`${charge.label}${calculation}: ${charge.amountMinorUnits === undefined ? "not yet confirmed" : formatNaira(charge.amountMinorUnits)} (${state}; ${charge.paymentTiming ?? "payment timing not yet confirmed"}; ${refund})`);
  }
  if (cost.unknowns.length) lines.push(`Lister to confirm: ${cost.unknowns.join("; ")}`);
  if (full) lines.push(`Calculated Total package: ${formatNaira(cost.calculatedTotalPackageMinorUnits)}`, `Entered Total package: ${cost.enteredTotalPackageMinorUnits === undefined ? "not yet confirmed" : formatNaira(cost.enteredTotalPackageMinorUnits)}`);
  return lines;
}

export function formatNaira(minorUnits: number): string {
  if (!Number.isSafeInteger(minorUnits) || minorUnits < 0) throw new Error("Homes amount exceeds safe minor units.");
  const amount = BigInt(minorUnits); const fraction = amount % 100n;
  return `₦${(amount / 100n).toLocaleString("en-NG")}${fraction ? `.${String(fraction).padStart(2, "0").replace(/0$/, "")}` : ""}`;
}

export function publicRentalCostBreakdown(cost: RentalCostBreakdown): RentalCostBreakdown {
  const { originalDescription: _privateDescription, ...publicCosts } = cost;
  return publicCosts;
}
