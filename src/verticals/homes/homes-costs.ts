export type HomesCostFee = {
  label: string;
  amountMinorUnits: number;
  cadence: "one_time" | "monthly" | "annual" | "unknown";
  dueTiming: "upfront" | "later" | "unknown";
  refundable?: boolean;
  periodsDueUpfront?: number;
  sourceEventId: string;
};

export function homesCostBreakdown(
  listing: { rentMinorUnits?: number; rentPeriod?: "monthly" | "annual"; rentPeriodsDueUpfront?: number; feesConfirmed: boolean },
  fees: HomesCostFee[],
): { knownUpfrontMinorUnits: number; complete: boolean; lines: string[]; unknowns: string[]; annualRentPlusFeesMinorUnits?: number; rentUpfront?: { amountMinorUnits: number; periods: number; period: 'monthly' | 'annual' }; fees: HomesCostFee[] } {
  const lines: string[] = ["Costs are supplier-reported:"];
  const unknowns: string[] = [];
  let knownUpfrontMinorUnits = 0;
  if (listing.rentMinorUnits && listing.rentPeriod && listing.rentPeriodsDueUpfront) {
    const rentDue = listing.rentMinorUnits * listing.rentPeriodsDueUpfront;
    if (!Number.isSafeInteger(rentDue)) throw new Error("Homes upfront rent exceeds safe minor units.");
    knownUpfrontMinorUnits = rentDue;
    lines.push(`Rent due upfront: ${formatNaira(rentDue)} (${listing.rentPeriodsDueUpfront} ${listing.rentPeriod === "monthly" ? "month" : "year"}${listing.rentPeriodsDueUpfront === 1 ? "" : "s"})`);
  } else { unknowns.push("rent periods due upfront"); lines.push("Rent due upfront: unknown"); }
  for (const fee of fees) {
    if (!Number.isSafeInteger(fee.amountMinorUnits) || fee.amountMinorUnits < 0) throw new Error("Homes fee exceeds safe minor units.");
    const refund = fee.refundable === undefined ? "refundability unknown" : fee.refundable ? "refundable" : "non-refundable";
    lines.push(`${fee.label}: ${formatNaira(fee.amountMinorUnits)} (${fee.cadence.replace("_", " ")}, ${fee.dueTiming === "unknown" ? "due time unknown" : `due ${fee.dueTiming}`}, ${refund}${fee.dueTiming === "upfront" && fee.cadence !== "one_time" ? `, upfront periods ${fee.periodsDueUpfront || "unknown"}` : ""})`);
    if (fee.dueTiming === "upfront") {
      const periods = fee.cadence === "one_time" ? 1 : fee.periodsDueUpfront;
      if (periods === undefined || periods === 0 || fee.cadence === "unknown") unknowns.push(`${fee.label} periods due upfront`);
      else knownUpfrontMinorUnits += fee.amountMinorUnits * periods;
      if (!Number.isSafeInteger(knownUpfrontMinorUnits)) throw new Error("Homes upfront cost exceeds safe minor units.");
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
  const rent = cost.rentUpfront;
  const lines = [rent ? `The supplier says you'll need ${formatNaira(rent.amountMinorUnits)} upfront for ${rent.periods} ${rent.period === 'monthly' ? 'month' : 'year'}${rent.periods === 1 ? '' : 's'} of rent.` : "The supplier hasn't confirmed the rent due upfront."];
  if (full) for (const fee of cost.fees) {
    const cadence = fee.cadence === 'one_time' ? 'a one-time charge' : fee.cadence === 'monthly' ? 'charged each month' : fee.cadence === 'annual' ? 'charged each year' : "charged on a schedule the supplier hasn't confirmed";
    const due = fee.dueTiming === 'upfront' ? 'due upfront' : fee.dueTiming === 'later' ? 'due later' : 'the due date is unconfirmed';
    const refund = fee.refundable === undefined ? "We don't yet know if it's refundable." : fee.refundable ? "It's refundable." : "It isn't refundable.";
    lines.push(`${fee.label} costs ${formatNaira(fee.amountMinorUnits)}. It's ${cadence}; ${due}. ${refund}${fee.dueTiming === 'upfront' && fee.cadence !== 'one_time' ? fee.periodsDueUpfront ? ` You'll pay for ${fee.periodsDueUpfront} periods upfront.` : ' The number of periods due upfront is unconfirmed.' : ''}`);
  }
  lines.push(cost.complete ? `The total upfront cost is ${formatNaira(cost.knownUpfrontMinorUnits)}.` : `The known upfront cost is ${formatNaira(cost.knownUpfrontMinorUnits)} so far. This is incomplete: we still need to confirm ${cost.unknowns.join(', ')}.`);
  if (full && cost.annualRentPlusFeesMinorUnits !== undefined && (!cost.complete || cost.annualRentPlusFeesMinorUnits !== cost.knownUpfrontMinorUnits)) lines.push(`For comparison, one year of rent plus the disclosed fees comes to ${formatNaira(cost.annualRentPlusFeesMinorUnits)}.`);
  return lines.join(full ? '\n\n' : ' ');
}

export function formatNaira(minorUnits: number): string {
  if (!Number.isSafeInteger(minorUnits) || minorUnits < 0) throw new Error("Homes amount exceeds safe minor units.");
  return `₦${(minorUnits / 100).toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}
