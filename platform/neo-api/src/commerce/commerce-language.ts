import { scanLocalValues } from "../shared/local-values";

export type NigerianPriceConstraint = {
  minimumPriceNaira?: number;
  maximumPriceNaira?: number;
  matchedText: string;
  start: number;
  end: number;
};

// Money that is not naira, written against a number. Model numbers and names like “Dollar Tree” carry none.
const FOREIGN_CODE = String.raw`(?:usd|gbp|eur|inr|ghs|kes|zar|cad|aud|aed|sar|cny|jpy|chf)`;
const FOREIGN_WORD = String.raw`(?:dollars?|euros?|bucks|cedis?|shillings?|rupees?|yen|yuan|dirhams?|riyals?|sterling)`;
// “British pounds”, “Hong Kong dollars”: up to two words naming whose money. Joining words are not such a name.
const WHOSE = String.raw`(?:(?!(?:naira|ngn|for|a|an|the|with|and|or|but|of|in|on|at|to|per|each|from|near|around)\b)[a-z][a-z.]*\s+){0,2}`;
const FOREIGN_PRICE = new RegExp(String.raw`(?:[$£€¥₹]|\b${FOREIGN_CODE}\b)\s*\d|\d\s*(?:[km]\b\s*)?${WHOSE}\b(?:${FOREIGN_CODE}|${FOREIGN_WORD})\b`, "i");
// After a price word, pounds and rand are money too; elsewhere “10 pounds” is a weight.
const FOREIGN_AFTER = new RegExp(String.raw`^\s*${WHOSE}(?:${FOREIGN_CODE}|${FOREIGN_WORD}|pounds?|rands?)\b`, "i");

/** One written amount, with any foreign mark, code or name around it. For callers that match wording beside a price. */
export const PRICE_AMOUNT = String.raw`(?:(?:(?:[a-z]{1,2})?\$|[£€¥₹]|\b${FOREIGN_CODE}\b)\s*)?\d[\d,.]*(?:\s?[km]\b)?(?:\s*(?:${FOREIGN_CODE}\b|${WHOSE}\b(?:${FOREIGN_WORD}|pounds?|rands?)\b))?`;

/** Whether the text writes an amount in a currency other than naira. */
export const hasForeignPrice = (input: string) => FOREIGN_PRICE.test(input)
  || scanLocalValues(input, "search").amounts.some(({ lead, range, end }) => (lead || range) && FOREIGN_AFTER.test(input.slice(end)));

export function parseNigerianPriceConstraint(input: string): NigerianPriceConstraint | undefined {
  let first: NigerianPriceConstraint | undefined;
  for (const { start, end, lead, range, qualifier, money } of scanLocalValues(input, "search").amounts) {
    // An amount in another currency is not a naira price, whatever digits it shares with one.
    if ((!lead && !range) || qualifier === "unclear" || FOREIGN_AFTER.test(input.slice(end))) continue;
    if (!money.ok) {
      if (range && money.reason !== "missing_unit") return undefined;
      continue;
    }
    const span = { start, end, matchedText: input.slice(start, end) };
    if (money.value.qualifier === "range") {
      const minimumPriceNaira = wholeNaira(money.value.minimumMinorUnits);
      const maximumPriceNaira = wholeNaira(money.value.maximumMinorUnits);
      return minimumPriceNaira && maximumPriceNaira ? { ...span, minimumPriceNaira, maximumPriceNaira } : undefined;
    }
    const price = wholeNaira(money.value.minorUnits);
    if (price === undefined) continue;
    const floor = qualifier === "floor";
    const current = { ...span, ...(floor ? { minimumPriceNaira: price } : { maximumPriceNaira: price }) };
    if (!first) first = current;
    else if (/^\s*(?:(?:and|but)\s+(?:(?:i|we)\s+)?|,\s*)?$/i.test(input.slice(first.end, start)) && (first.minimumPriceNaira === undefined) === floor) {
      const minimumPriceNaira = floor ? price : first.minimumPriceNaira!;
      const maximumPriceNaira = floor ? first.maximumPriceNaira! : price;
      return minimumPriceNaira <= maximumPriceNaira ? { minimumPriceNaira, maximumPriceNaira, start: first.start, end, matchedText: input.slice(first.start, end) } : undefined;
    } else if (first.maximumPriceNaira === undefined && !floor) first = current;
  }
  return first;
}

function wholeNaira(minorUnits: number): number | undefined {
  return minorUnits % 100 === 0 ? positiveNaira(minorUnits / 100) : undefined;
}

export function stripNigerianPriceConstraint(input: string): string {
  const parsed = parseNigerianPriceConstraint(input);
  return parsed ? `${input.slice(0, parsed.start)} ${input.slice(parsed.end)}` : input;
}

export function formatNigerianPriceConstraint(input: {
  minimumPriceNaira?: number;
  maximumPriceNaira?: number;
}): string | undefined {
  const minimum = positiveNaira(input.minimumPriceNaira);
  const maximum = positiveNaira(input.maximumPriceNaira);

  if (minimum !== undefined && maximum !== undefined) {
    const low = Math.min(minimum, maximum);
    const high = Math.max(minimum, maximum);
    return `between ₦${formatNaira(low)} and ₦${formatNaira(high)}`;
  }
  if (maximum !== undefined) return `under ₦${formatNaira(maximum)}`;
  if (minimum !== undefined) return `from ₦${formatNaira(minimum)}`;
  return undefined;
}

function positiveNaira(value: number | undefined): number | undefined {
  return Number.isSafeInteger(value) && (value ?? 0) > 0 && (value ?? 0) <= 10_000_000_000 ? value : undefined;
}

function formatNaira(value: number): string {
  return new Intl.NumberFormat("en-NG", { maximumFractionDigits: 0 }).format(value);
}
