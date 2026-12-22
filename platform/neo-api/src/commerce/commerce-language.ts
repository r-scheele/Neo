import { scanLocalValues, parseLocalMoney } from "../shared/local-values";

export type NigerianPriceConstraint = {
  minimumPriceNaira?: number;
  maximumPriceNaira?: number;
  matchedText: string;
  start: number;
  end: number;
};

export function parseNigerianPriceConstraint(input: string): NigerianPriceConstraint | undefined {
  let first: NigerianPriceConstraint | undefined;
  for (const amount of scanLocalValues(input).amounts) {
    const { start, end, range, token, prefix, quantity, digits } = amount;
    if (quantity || range?.quantity || (!prefix && !range)) continue;
    const matchedText = input.slice(start, end);
    const declaredCurrency = !!prefix && !/^i\s/i.test(prefix) && Number(digits.replaceAll(",", "")) >= (range ? 1000 : 100);
    const parsed = parseLocalMoney(range ? `${token} to ${range.token}` : `${prefix} ${token}`, { declaredCurrency });
    if (!parsed.ok) {
      if (range && parsed.reason !== "missing_unit") return undefined;
      continue;
    }
    const span = { start, end, matchedText };
    if (parsed.value.qualifier === "range") {
      const minimumPriceNaira = wholeNaira(parsed.value.minimumMinorUnits);
      const maximumPriceNaira = wholeNaira(parsed.value.maximumMinorUnits);
      return minimumPriceNaira && maximumPriceNaira ? { ...span, minimumPriceNaira, maximumPriceNaira } : undefined;
    }
    const price = wholeNaira(parsed.value.minorUnits);
    if (price === undefined) continue;
    const floor = parsed.value.qualifier === "floor";
    const current = { ...span, ...(floor ? { minimumPriceNaira: price } : { maximumPriceNaira: price }) };
    if (!first) first = current;
    else if (/^\s+and\s+$/i.test(input.slice(first.end, start)) && (first.minimumPriceNaira === undefined) === floor) {
      const minimumPriceNaira = floor ? price : first.minimumPriceNaira!;
      const maximumPriceNaira = floor ? first.maximumPriceNaira! : price;
      return minimumPriceNaira <= maximumPriceNaira ? { minimumPriceNaira, maximumPriceNaira, start: first.start, end, matchedText: input.slice(first.start, end) } : undefined;
    } else return first;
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
