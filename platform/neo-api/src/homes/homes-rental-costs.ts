import { parseLocalMoney } from "../shared/local-values";
import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "../shared/db";
import type { HomesListingScope } from "./homes-listings";
import { formatNaira, homesCostBreakdown } from "./homes-costs";
import { getHomesListingOwned, listHomesListingFees, publicHomesAreaLabel } from "./homes-listings";

export type RentalFeeType = {
  id: string; version: number; displayName: string; shortName?: string; aliases: string[];
  acceptsFixed: boolean; acceptsPercentage: boolean; percentageBases: string[]; maxPercentageBasisPoints: number;
  normallyIncluded: boolean; paymentStages: { id: string; label: string; allowIncluded?: boolean }[]; defaultPaymentStage: string;
  refundabilityRequired: boolean; customNameRequired: boolean; active: boolean;
};
export type RentalChargeInput = {
  feeTypeId: string; feePolicyVersion: number; amount?: string; percentage?: string; calculationBase?: string;
  inclusion: "included" | "separate" | "unconfirmed"; paymentStage?: string;
  refundable?: boolean; customName?: string; explanation?: string;
};
export type RentalCostsInput = {
  rent: string; rentPeriod: "monthly" | "annual"; rentPeriods: number;
  charges: RentalChargeInput[]; enteredTotalPackage?: string; otherChargesConfirmed: boolean; originalDescription?: string;
};
export type RentalCharge = {
  feeTypeId: string; feePolicyVersion: number; label: string; shortName?: string;
  amountMinorUnits?: number; percentageBasisPoints?: number; calculationBase?: string; calculationBaseMinorUnits?: number;
  inclusion: RentalChargeInput["inclusion"]; paymentStage?: string; paymentTiming?: string; refundable?: boolean;
  explanation?: string; confirmedBy: string;
};
export type RentalCostBreakdown = {
  schemaVersion: "homes-rental-costs-v1"; listingVersion?: number; rentMinorUnits: number; rentPeriod: "monthly" | "annual"; rentPeriods: number;
  rentTotalMinorUnits: number; charges: RentalCharge[]; calculatedTotalPackageMinorUnits: number; enteredTotalPackageMinorUnits?: number;
  totalPackageMinorUnits?: number; complete: boolean; unknowns: string[]; errors: { field: string; message: string }[];
  originalDescription?: string;
};

export class RentalCostError extends Error {
  constructor(public field: string, message: string, public status = 400) { super(message); }
}

export function validateRentalCostDraft(value: unknown): asserts value is RentalCostsInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RentalCostError("Costs", "Enter a structured cost draft.");
  const input = value as Record<string, unknown>;
  // A NUL has no place in cost text, and PostgreSQL's JSON type cannot hold it.
  JSON.stringify(input, (_key, item: unknown) => {
    if (typeof item === "string" && item.includes("\0")) throw new RentalCostError("Costs", "Costs: remove the unsupported control character.");
    return item;
  });
  for (const [field, label, limit, required] of [["rent", "Rent", 100, true], ["enteredTotalPackage", "Entered Total package", 100, false], ["originalDescription", "Description", 12000, false]] as const) {
    if ((required || input[field] !== undefined) && (typeof input[field] !== "string" || input[field].length > limit)) throw new RentalCostError(label, `${label}: enter text of at most ${limit} characters.`);
  }
  if (input.rentPeriod !== "monthly" && input.rentPeriod !== "annual") throw new RentalCostError("Rent period", "Rent period: choose monthly or annual.");
  if (!Number.isSafeInteger(input.rentPeriods) || Number(input.rentPeriods) < 0 || Number(input.rentPeriods) > 24) throw new RentalCostError("Rent periods", "Rent periods: enter a whole number from 1 to 24, or leave 0 while unconfirmed.");
  if (!Array.isArray(input.charges) || input.charges.length > 30 || typeof input.otherChargesConfirmed !== "boolean") throw new RentalCostError("Charges", "Review up to 30 disclosed charges and confirm whether other charges exist.");
  input.charges.forEach((item: unknown, index: number) => {
    const field = `Charge ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new RentalCostError(field, `${field}: enter an allowed fee type and clear values.`);
    const charge = item as Record<string, unknown>;
    if (typeof charge.feeTypeId !== "string" || !charge.feeTypeId || !Number.isSafeInteger(charge.feePolicyVersion) || Number(charge.feePolicyVersion) < 1) throw new RentalCostError(field, `${field}: enter an allowed fee type and version.`);
    if (typeof charge.inclusion !== "string" || !["included", "separate", "unconfirmed"].includes(charge.inclusion)) throw new RentalCostError(field, `${field}: choose included, paid separately or not yet confirmed.`);
    for (const name of ["amount", "percentage", "calculationBase", "paymentStage", "customName", "explanation"]) {
      const limit = name === "explanation" ? 500 : 100;
      if (charge[name] !== undefined && (typeof charge[name] !== "string" || charge[name].length > limit)) throw new RentalCostError(field, `${field}: ${name} must be text of at most ${limit} characters.`);
    }
    if (charge.refundable !== undefined && typeof charge.refundable !== "boolean") throw new RentalCostError(field, `${field}: confirm refundability or leave it unknown.`);
  });
}
const maximum = BigInt(Number.MAX_SAFE_INTEGER);
function safe(value: bigint, field: string): number {
  if (value < 0n || value > maximum) throw new RentalCostError(field, `${field}: amount exceeds safe minor units.`);
  return Number(value);
}

export function parseRentalAmount(input: string, field = "Amount", allowZero = true): number {
  if (typeof input !== "string" || input.length > 100) throw new RentalCostError(field, `${field}: enter a clear Naira amount.`);
  const exactField = /^(?:₦\s*|NGN\s*)?[\d,]+(?:\.\d{1,2})?\s*(?:k|m|million)?$/i.test(input.trim());
  const parsed = parseLocalMoney(input, { declaredCurrency: true });
  if (parsed.ok && exactField && parsed.value.qualifier === "exact") {
    const amount = parsed.value.minorUnits;
    if (!allowZero && amount === 0) throw new RentalCostError(field, `${field}: enter an amount greater than zero.`);
    return amount;
  }
  if (!parsed.ok && parsed.reason === "unsafe_amount") throw new RentalCostError(field, `${field}: amount exceeds safe minor units.`);
  throw new RentalCostError(field, `${field}: what exact Naira amount do you mean by “${input.slice(0, 70)}”?`);
}

export function parseRentalPercentage(input: string, policy: RentalFeeType): number {
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?\s*%?$/.exec(input.trim());
  if (!match) throw new RentalCostError(policy.displayName, `${policy.displayName}: enter a clear percentage with up to two decimal places.`);
  const basisPoints = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  if (basisPoints <= 0 || basisPoints > policy.maxPercentageBasisPoints) throw new RentalCostError(policy.displayName, `${policy.displayName}: percentage must be above 0 and at most ${policy.maxPercentageBasisPoints / 100}%.`);
  return basisPoints;
}

export async function listRentalFeeTypes(db: AppDatabase, activeOnly = true): Promise<RentalFeeType[]> {
  const rows = await db.query(`SELECT * FROM homes_rental_fee_types WHERE ($1 = FALSE OR active = TRUE) ORDER BY display_name, version`, [activeOnly]);
  return rows.map((r) => ({ id: String(r.id), version: Number(r.version), displayName: String(r.display_name),
    ...(r.short_name ? { shortName: String(r.short_name) } : {}), aliases: JSON.parse(String(r.aliases_json)),
    acceptsFixed: Boolean(r.accepts_fixed), acceptsPercentage: Boolean(r.accepts_percentage), percentageBases: JSON.parse(String(r.percentage_bases_json)),
    maxPercentageBasisPoints: Number(r.max_percentage_basis_points), normallyIncluded: Boolean(r.normally_included), paymentStages: JSON.parse(String(r.payment_stages_json)),
    defaultPaymentStage: String(r.default_payment_stage), refundabilityRequired: Boolean(r.refundability_required), customNameRequired: Boolean(r.custom_name_required), active: Boolean(r.active) }));
}

export function calculateRentalCosts(input: RentalCostsInput, policies: RentalFeeType[]): RentalCostBreakdown {
  validateRentalCostDraft(input);
  const rentMinorUnits = parseRentalAmount(input.rent, "Rent", false);
  if (!Number.isSafeInteger(input.rentPeriods) || input.rentPeriods < 1 || input.rentPeriods > 24) throw new RentalCostError("Rent periods", "Rent periods: enter a whole number from 1 to 24.");
  const unknowns: string[] = [];
  const errors: RentalCostBreakdown["errors"] = [];
  const seen = new Set<string>();
  const charges = input.charges.map((item): RentalCharge => {
    const policy = policies.find((p) => p.id === item.feeTypeId && p.version === item.feePolicyVersion && p.active);
    if (!policy) throw new RentalCostError("Fee type", "Fee type: this policy is inactive or changed. Refresh the fee types.");
    const label = policy.customNameRequired ? item.customName?.trim() : policy.displayName;
    if (!label || label.length > 100 || /[\r\n\x00-\x1f]/.test(label)) throw new RentalCostError("Charge name", "Charge name: enter a clear name of at most 100 characters.");
    if (policy.customNameRequired && (!item.explanation?.trim() || item.explanation.length > 500)) throw new RentalCostError(label, `${label}: explain what this charge covers (up to 500 characters).`);
    const key = `${policy.id}:${label.toLowerCase()}`;
    if (seen.has(key)) throw new RentalCostError(label, `${label}: combine duplicate charges into one line.`);
    seen.add(key);
    const stage = policy.paymentStages.find((s) => s.id === item.paymentStage);
    if (item.paymentStage && !stage) throw new RentalCostError(label, `${label}: choose an allowed payment stage.`);
    if (item.inclusion === "included" && stage?.allowIncluded === false) throw new RentalCostError(label, `${label}: this charge is due later and must be paid separately.`);
    if (!stage) unknowns.push(`${label}: payment timing, lister to confirm`);
    if (policy.refundabilityRequired && item.refundable === undefined) unknowns.push(`${label}: refundability, lister to confirm`);
    let amountMinorUnits: number | undefined;
    let percentageBasisPoints: number | undefined;
    if (item.percentage?.trim()) {
      if (item.amount?.trim() || !policy.acceptsPercentage || item.calculationBase !== "rent" || !policy.percentageBases.includes(item.calculationBase)) throw new RentalCostError(label, `${label}: choose either an allowed percentage of rent or a fixed amount.`);
      percentageBasisPoints = parseRentalPercentage(item.percentage, policy);
      // Round once to the nearest kobo, half up, entirely in integer arithmetic.
      amountMinorUnits = safe((BigInt(rentMinorUnits) * BigInt(percentageBasisPoints) + 5000n) / 10000n, label);
    } else if (item.amount?.trim()) {
      if (!policy.acceptsFixed || item.calculationBase) throw new RentalCostError(label, `${label}: this calculation is not allowed.`);
      amountMinorUnits = parseRentalAmount(item.amount, label);
    }
    if (amountMinorUnits === undefined) unknowns.push(`${label}: amount, lister to confirm`);
    if (item.inclusion === "unconfirmed") unknowns.push(`${label}: inclusion in Total package, lister to confirm`);
    return { feeTypeId: policy.id, feePolicyVersion: policy.version, label, ...(policy.shortName ? { shortName: policy.shortName } : {}),
      ...(amountMinorUnits !== undefined ? { amountMinorUnits } : {}), ...(percentageBasisPoints !== undefined ? { percentageBasisPoints, calculationBase: item.calculationBase, calculationBaseMinorUnits: rentMinorUnits } : {}),
      inclusion: item.inclusion, ...(stage ? { paymentStage: stage.id, paymentTiming: stage.label } : {}),
      ...(item.refundable !== undefined ? { refundable: item.refundable } : {}), ...(item.explanation ? { explanation: item.explanation.trim() } : {}), confirmedBy: "Lister" };
  });
  if (!input.otherChargesConfirmed) unknowns.push("Other mandatory charges: lister to confirm");
  const rentTotalMinorUnits = safe(BigInt(rentMinorUnits) * BigInt(input.rentPeriods), "Rent");
  const calculatedTotalPackageMinorUnits = safe(charges.reduce((sum, fee) => sum + (fee.inclusion === "included" ? BigInt(fee.amountMinorUnits ?? 0) : 0n), BigInt(rentTotalMinorUnits)), "Total package");
  const enteredTotalPackageMinorUnits = input.enteredTotalPackage?.trim() ? parseRentalAmount(input.enteredTotalPackage, "Entered Total package", false) : undefined;
  if (enteredTotalPackageMinorUnits !== undefined && enteredTotalPackageMinorUnits !== calculatedTotalPackageMinorUnits) errors.push({ field: "enteredTotalPackage", message: `Your included charges add up to ${formatNaira(calculatedTotalPackageMinorUnits)}. Review the Total package before publishing.` });
  if (unknowns.length === 0 && enteredTotalPackageMinorUnits === undefined) errors.push({ field: "enteredTotalPackage", message: "Enter the Total package to confirm the included charges." });
  const complete = unknowns.length === 0 && errors.length === 0;
  return { schemaVersion: "homes-rental-costs-v1", rentMinorUnits, rentPeriod: input.rentPeriod, rentPeriods: input.rentPeriods, rentTotalMinorUnits, charges, calculatedTotalPackageMinorUnits,
    ...(enteredTotalPackageMinorUnits !== undefined ? { enteredTotalPackageMinorUnits } : {}), ...(complete ? { totalPackageMinorUnits: calculatedTotalPackageMinorUnits } : {}),
    complete, unknowns, errors, ...(input.originalDescription !== undefined ? { originalDescription: input.originalDescription } : {}) };
}

export type LegacyRentalCostDisclosure = { lines: string[]; knownMinorUnits: number; complete: boolean };
export async function legacyRentalCostEntry(db: AppDatabase, scope: HomesListingScope): Promise<{ input: RentalCostsInput; previous?: LegacyRentalCostDisclosure }> {
  const listing = await getHomesListingOwned(db, scope);
  const fees = await listHomesListingFees(db, scope);
  const policies = await listRentalFeeTypes(db);
  const legacy = homesCostBreakdown({ ...listing, rentalCosts: undefined }, fees);
  const custom = policies.find(policy => policy.customNameRequired && policy.acceptsFixed);
  const charges = fees.map(fee => {
    const policy = policies.find(policy => [policy.displayName, policy.shortName, ...policy.aliases].some(label => label?.toLowerCase() === fee.label.toLowerCase())) ?? custom;
    if (!policy) throw new RentalCostError("Fee types", "An active fee type is needed to review the existing disclosed charges.", 409);
    const periods = fee.dueTiming !== "upfront" || fee.cadence === "one_time" ? 1 : fee.periodsDueUpfront;
    const amount = periods && fee.cadence !== "unknown" ? safe(BigInt(fee.amountMinorUnits) * BigInt(periods), fee.label) : undefined;
    const timing = fee.dueTiming === "upfront" ? policy.defaultPaymentStage : fee.dueTiming === "later" ? policy.paymentStages.find(stage => stage.allowIncluded === false)?.id : undefined;
    return { feeTypeId: policy.id, feePolicyVersion: policy.version, ...(amount !== undefined ? { amount: formatNaira(amount) } : {}),
      inclusion: fee.dueTiming === "upfront" ? "included" as const : fee.dueTiming === "later" ? "separate" as const : "unconfirmed" as const,
      paymentStage: timing, refundable: fee.refundable,
      ...(policy.customNameRequired ? { customName: fee.label, explanation: "" } : {}) };
  });
  return { input: { rent: listing.rentMinorUnits === undefined ? "" : formatNaira(listing.rentMinorUnits), rentPeriod: listing.rentPeriod ?? "annual",
    rentPeriods: listing.rentMinorUnits ? listing.rentPeriodsDueUpfront ?? 0 : 1, charges, otherChargesConfirmed: listing.feesConfirmed,
    ...(legacy.complete ? { enteredTotalPackage: formatNaira(legacy.knownUpfrontMinorUnits) } : {}) },
    ...(fees.length || listing.rentMinorUnits ? { previous: { lines: legacy.lines, knownMinorUnits: legacy.knownUpfrontMinorUnits, complete: legacy.complete } } : {}) };
}

export type RentalCostExtraction = { originalDescription: string; apartmentType?: string; areaLabel?: string; publicAreaLabel?: string; input: Partial<RentalCostsInput>; clarification?: { field: string; question: string }; notices: string[] };
export function extractRentalCosts(description: string, policies: RentalFeeType[]): RentalCostExtraction {
  if (typeof description !== "string" || !description.trim() || description.length > 12000) throw new RentalCostError("Description", "Enter a description of at most 12,000 characters.");
  const result: RentalCostExtraction = { originalDescription: description, input: { charges: [], originalDescription: description }, notices: [] };
  const bedroom = /\b(one|two|three|four|five|\d+)\s*[- ]?bed(?:room)?\b/i.exec(description);
  if (bedroom) result.apartmentType = `${bedroom[1]!.toLowerCase()} bedroom`;
  const area = /\b(?:for rent in|located in|located at)\s+([^\n.!?]+)/i.exec(description);
  if (area) result.areaLabel = area[1]!.trim().replace(/\b(\d+(?:st|nd|rd|th)\s+Avenue)\s+(?=[A-Z])/i, "$1, ");
  if (result.areaLabel) result.publicAreaLabel = publicHomesAreaLabel(result.areaLabel)
    ?? publicHomesAreaLabel(result.areaLabel.split(",").map(part => part.trim()).filter(part => publicHomesAreaLabel(part)).join(", "));
  const assignments = new Set<string>();
  const ambiguous = (field: string, value: string) => { result.clarification ??= { field, question: `${field}: what exact ${value.includes("%") ? "percentage" : "Naira amount"} do you mean by “${value.slice(0, 70)}”?` }; };
  const labels = new Set(["rent", "total package", ...policies.filter(p => p.active).flatMap(p => [p.displayName, p.shortName, ...p.aliases].filter((name): name is string => Boolean(name)).map(name => name.toLowerCase()))]);
  const lines: string[] = [];
  let costLine: number | undefined;
  for (const raw of description.split(/\r?\n|;\s*|[.!?]\s+(?=[A-Za-z])/).map(s => s.trim()).filter(Boolean)) {
    const label = /^(.+?)(?<!\s)(?:\s+is|\s*:)\s*.+$/i.exec(raw)?.[1]?.trim().toLowerCase();
    // Keep unlabelled money corrections with the preceding field so they cannot silently choose its first amount.
    if (costLine !== undefined && !labels.has(label ?? "") && /₦|\bNGN\b|\b\d[\d,.]*\s*(?:k|m|million|thousand|naira|%)(?=\W|$)|\b\d[\d,.]*\s+(?:a|per|\/)\s*(?:year|month|annum)\b|^\D*\d+(?:[,.]\d+)*(?:\s+or\s+\d+(?:[,.]\d+)*)*[.!?]?$/i.test(raw)) lines[costLine] += ` ${raw}`;
    else { if (labels.has(label ?? "")) costLine = lines.length; lines.push(raw); }
  }
  for (const raw of lines) {
    const match = /^(.+?)(?<!\s)\s+(?:is|:)\s*(.+)$/i.exec(raw) ?? /^(.+?)(?<!\s)\s*:\s*(.+)$/.exec(raw);
    if (!match) continue;
    const label = match[1]!.trim().toLowerCase(); const value = match[2]!.replace(/[.]$/, "").trim();
    const field = /^(rent|total package)$/.test(label) ? label : undefined;
    const policy = policies.find((p) => p.active && [p.displayName, p.shortName, ...p.aliases].some((name) => name?.toLowerCase() === label));
    if (!field && !policy) { result.notices.push(`Review this line: ${raw}`); continue; }
    const assignment = field ?? policy!.id;
    if (assignments.has(assignment)) {
      ambiguous(policy?.displayName ?? label, value);
      if (field === "rent") result.input.rent = `${result.input.rent} or ${value}`;
      else if (field === "total package") result.input.enteredTotalPackage = `${result.input.enteredTotalPackage} or ${value}`;
      else {
        const previous = result.input.charges!.find(fee => fee.feeTypeId === policy!.id)!;
        previous.amount = `${previous.amount ?? previous.percentage} or ${value}`; previous.percentage = undefined; previous.calculationBase = undefined;
      }
      continue;
    }
    assignments.add(assignment);
    try {
      if (field === "rent") {
        const period = /(?:(?:(?:per|a)\s+|\/)(?:month|year|annum)|\s(?:monthly|annually|annual))$/i.exec(value);
        const amount = period ? value.slice(0, period.index).trim() : value;
        parseRentalAmount(amount, "Rent", false); result.input.rent = amount;
        if (period) result.input.rentPeriod = /month/i.test(period[0]) ? "monthly" : "annual";
      } else if (field === "total package") { parseRentalAmount(value, "Total package", false); result.input.enteredTotalPackage = value; }
      else if (policy) {
        const percent = /^\d+(?:\.\d{1,2})?\s*%(?:\s+of\s+rent)?$/i.test(value);
        if (percent) { if (!policy.acceptsPercentage || !policy.percentageBases.includes("rent")) throw new Error("Percentage not allowed"); parseRentalPercentage(value.replace(/\s+of\s+rent$/i, ""), policy); }
        else parseRentalAmount(value, policy.displayName);
        result.input.charges!.push({ feeTypeId: policy.id, feePolicyVersion: policy.version, ...(percent ? { percentage: value.replace(/\s+of\s+rent$/i, ""), calculationBase: "rent" } : { amount: value }),
          inclusion: policy.normallyIncluded ? "included" : "separate", paymentStage: policy.defaultPaymentStage });
      }
    } catch {
      ambiguous(policy?.displayName ?? label, value);
      if (field === "rent") result.input.rent = value;
      else if (field === "total package") result.input.enteredTotalPackage = value;
      else if (policy) result.input.charges!.push({ feeTypeId: policy.id, feePolicyVersion: policy.version, amount: value,
        inclusion: policy.normallyIncluded ? "included" : "separate", paymentStage: policy.defaultPaymentStage });
    }
  }
  if (!result.input.rentPeriod) result.notices.push("Rent period: confirm monthly or annual.");
  result.notices.push("Review each proposed inclusion and payment timing. Confirm whether any other charges apply.");
  return result;
}

type ReviewRow = Record<string, unknown> & { id: string; tenant_id: string; listing_id: string; owner_participant_id: string; listing_version: number; input_json: string; breakdown_json: string; previous_breakdown_json: string | null; previous_legacy_json: string | null; digest: string; request_digest: string; expires_at: string; confirmed_at: string | null; confirmed_listing_version: number | null };
export type RentalCostReview = { id: string; listingId: string; listingVersion: number; digest: string; expiresAt: string; input: RentalCostsInput; breakdown: RentalCostBreakdown; previous?: RentalCostBreakdown; previousLegacy?: LegacyRentalCostDisclosure; confirmedListingVersion?: number };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function reviewView(row: ReviewRow): RentalCostReview { return { id: row.id, listingId: row.listing_id, listingVersion: row.listing_version, digest: row.digest, expiresAt: row.expires_at, input: JSON.parse(row.input_json), breakdown: JSON.parse(row.breakdown_json), ...(row.previous_breakdown_json ? { previous: JSON.parse(row.previous_breakdown_json) } : {}), ...(row.previous_legacy_json ? { previousLegacy: JSON.parse(row.previous_legacy_json) } : {}), ...(row.confirmed_listing_version ? { confirmedListingVersion: row.confirmed_listing_version } : {}) }; }

export async function stageRentalCostReview(db: AppDatabase, scope: HomesListingScope & { expectedVersion: number; requestKey: string; costs: RentalCostsInput; now?: string }): Promise<RentalCostReview> {
  if (typeof scope.requestKey !== "string" || !scope.requestKey.trim() || scope.requestKey.length > 200) throw new RentalCostError("Request", "A bounded request key is required.");
  return db.transaction(async (tx) => {
    const listing = await tx.queryOne("SELECT * FROM homes_listings WHERE id=$1 AND tenant_id=$2 AND owner_participant_id=$3 AND conversation_identity=$4 FOR UPDATE", [scope.listingId, scope.tenantId, scope.ownerParticipantId, scope.conversationIdentity]);
    if (!listing) throw new RentalCostError("Listing", "Listing is not available in this account.", 404);
    const requestDigest = hash({ expectedVersion: scope.expectedVersion, costs: scope.costs });
    const existing = await tx.queryOne<ReviewRow>("SELECT * FROM homes_rental_cost_reviews WHERE tenant_id=$1 AND listing_id=$2 AND request_key=$3", [scope.tenantId, scope.listingId, scope.requestKey]);
    if (existing) { if (existing.request_digest !== requestDigest) throw new RentalCostError("Request", "This request key was already used for different costs.", 409);
      if (!existing.confirmed_at) {
        if (Number(listing.version) !== existing.listing_version) throw new RentalCostError("Listing", "Listing changed. Refresh before reviewing costs.", 409);
        if (existing.expires_at <= (scope.now ?? new Date().toISOString())) throw new RentalCostError("Review", "This cost review expired. Prepare a fresh itemised review.", 409);
        const current = calculateRentalCosts(JSON.parse(existing.input_json), await listRentalFeeTypes(tx)); current.listingVersion = existing.listing_version + 1;
        if (hash(current) !== hash(JSON.parse(existing.breakdown_json))) throw new RentalCostError("Review", "Fee policies changed. Prepare a fresh itemised review.", 409);
      }
      return reviewView(existing); }
    if (!["draft", "review", "published"].includes(String(listing.status)) || Number(listing.version) !== scope.expectedVersion) throw new RentalCostError("Listing", "Listing changed. Refresh before reviewing costs.", 409);
    const breakdown = calculateRentalCosts(scope.costs, await listRentalFeeTypes(tx));
    breakdown.listingVersion = Number(listing.version) + 1;
    const previousLegacy = listing.rental_costs_json ? undefined : (await legacyRentalCostEntry(tx, scope)).previous;
    const now = scope.now ?? new Date().toISOString(); const expiresAt = new Date(Date.parse(now) + 30 * 60000).toISOString();
    const id = randomUUID(); const digest = hash({ listingId: scope.listingId, listingVersion: scope.expectedVersion, breakdown, previousLegacy });
    await tx.execute(`INSERT INTO homes_rental_cost_reviews (id,tenant_id,listing_id,owner_participant_id,listing_version,input_json,breakdown_json,previous_breakdown_json,previous_legacy_json,digest,request_key,request_digest,created_at,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [id, scope.tenantId, scope.listingId, scope.ownerParticipantId, scope.expectedVersion, JSON.stringify(scope.costs), JSON.stringify(breakdown), listing.rental_costs_json ?? null, previousLegacy ? JSON.stringify(previousLegacy) : null, digest, scope.requestKey, requestDigest, now, expiresAt]);
    return reviewView((await tx.queryOne<ReviewRow>("SELECT * FROM homes_rental_cost_reviews WHERE id=$1", [id]))!);
  });
}

export async function confirmRentalCostReview(db: AppDatabase, scope: HomesListingScope & { reviewId: string; digest: string; confirmed: boolean; onPublishedChange?: (db: AppDatabase, listingVersion: number) => Promise<void>; now?: string }): Promise<RentalCostReview> {
  if (scope.confirmed !== true) throw new RentalCostError("Confirmation", "Confirm the complete itemised cost review.");
  return db.transaction(async (tx) => {
    const listing = await tx.queryOne("SELECT * FROM homes_listings WHERE id=$1 AND tenant_id=$2 AND owner_participant_id=$3 AND conversation_identity=$4 FOR UPDATE", [scope.listingId, scope.tenantId, scope.ownerParticipantId, scope.conversationIdentity]);
    if (!listing) throw new RentalCostError("Listing", "Listing is not available in this account.", 404);
    const row = await tx.queryOne<ReviewRow>("SELECT * FROM homes_rental_cost_reviews WHERE id=$1 AND tenant_id=$2 AND listing_id=$3 AND owner_participant_id=$4 FOR UPDATE", [scope.reviewId, scope.tenantId, scope.listingId, scope.ownerParticipantId]);
    if (!row || row.digest !== scope.digest) throw new RentalCostError("Review", "Review these exact costs again.", 409);
    if (row.confirmed_at) return reviewView(row);
    const now = scope.now ?? new Date().toISOString();
    if (Number(listing.version) !== row.listing_version || row.expires_at <= now || !["draft", "review", "published"].includes(String(listing.status))) throw new RentalCostError("Review", "Listing changed or review expired. Review the current costs.", 409);
    if (listing.status === "published" && !scope.onPublishedChange) throw new RentalCostError("Costs", "Published cost changes need the authorised matching and notification path.", 503);
    const review = reviewView(row);
    const current = calculateRentalCosts(review.input, await listRentalFeeTypes(tx)); current.listingVersion = row.listing_version + 1;
    if (hash(current) !== hash(review.breakdown)) throw new RentalCostError("Review", "Fee policies changed. Review the current costs again.", 409);
    if (current.errors.length) throw new RentalCostError(current.errors[0]!.field, current.errors[0]!.message);
    await tx.execute(`UPDATE homes_listings SET rent_minor_units=$1,currency='NGN',rent_period=$2,rent_periods_due_upfront=$3,fees_confirmed=$4,rental_costs_json=$5,
      version=version+1,review_digest=NULL,status=CASE WHEN status='published' THEN 'published' ELSE 'draft' END,updated_at=$6 WHERE id=$7`, [current.rentMinorUnits, current.rentPeriod, current.rentPeriods, review.input.otherChargesConfirmed, JSON.stringify(current), now, scope.listingId]);
    await tx.execute("UPDATE platform_pending_confirmations SET status='invalidated',updated_at=$1 WHERE tenant_id=$2 AND domain='homes' AND subject_id=$3 AND status='awaiting_confirmation'", [now, scope.tenantId, scope.listingId]);
    await tx.execute("UPDATE homes_rental_cost_reviews SET confirmed_at=$1,confirmed_listing_version=$2 WHERE id=$3", [now, current.listingVersion, row.id]);
    await tx.execute("DELETE FROM homes_rental_cost_drafts WHERE tenant_id=$1 AND listing_id=$2 AND owner_participant_id=$3", [scope.tenantId, scope.listingId, scope.ownerParticipantId]);
    await tx.execute(`INSERT INTO homes_listing_events (id,tenant_id,listing_id,owner_participant_id,actor_id,event_type,from_status,to_status,listing_version,source_event_id,trace_id,metadata_json,created_at)
      VALUES ($1,$2,$3,$4,$5,'rental_costs_confirmed',$6,$7,$8,$9,$10,$11,$12)`, [randomUUID(), scope.tenantId, scope.listingId, scope.ownerParticipantId, scope.actorId, listing.status, listing.status === "published" ? "published" : "draft", current.listingVersion, row.id, row.id, JSON.stringify({ reviewId: row.id, digest: row.digest }), now]);
    if (listing.status === "published") await scope.onPublishedChange!(tx, current.listingVersion!);
    return { ...review, confirmedListingVersion: current.listingVersion };
  });
}
