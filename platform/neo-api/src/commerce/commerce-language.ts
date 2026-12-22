import { parseLocalMoney } from "../shared/local-values";

export type NigerianPriceConstraint = {
  minimumPriceNaira?: number;
  maximumPriceNaira?: number;
  matchedText: string;
  start: number;
  end: number;
};

const PRICE_AMOUNT = String.raw`(?:₦\s*|#|ngn\s*)?(?:\d[\d,]*(?:\.\d+)?)(?:\s*(?:thousand|million|k|m))?(?![\w.]|,\d)`;
const PRICE_RANGE = new RegExp(
  String.raw`(?<![\w/#.\d,+-])(?:\b(?:between|from)\s+)?${PRICE_AMOUNT}\s*(?:-|–|—|\bto\b|\band\b|\breach\b)\s*${PRICE_AMOUNT}(?![/.-]\w)`,
  "i",
);
const PRICE_BOUND = new RegExp(
  String.raw`\b(?:under|below|around|max(?:imum)?|up\s+to|less\s+than|at\s+most|(?:not|no)\s+more\s+than|no\s+pass|(?:my\s+)?budget(?:\s+(?:of|is|na))?(?:\s+around)?|i\s+(?:get|have)|above|over|at\s+least|min(?:imum)?|(?:not|no)\s+less\s+than|from)\s*${PRICE_AMOUNT}(?![/.-]\w)`,
  "i",
);

export function parseNigerianPriceConstraint(input: string): NigerianPriceConstraint | undefined {
  const searchable = input.replace(/(?:https?:\/\/|www\.)\S+/gi, (url) => " ".repeat(url.length));
  const range = PRICE_RANGE.exec(searchable);
  const rangeValue = range && parseLocalMoney(range[0]);
  // An invalid monetary range cannot be safely reduced to a one-sided bound.
  if (rangeValue && !rangeValue.ok && rangeValue.reason !== "missing_unit") return undefined;
  const match = rangeValue?.ok ? range : PRICE_BOUND.exec(searchable);
  if (!match) return undefined;
  const parsed = match === range ? rangeValue : parseLocalMoney(match[0]);
  if (!parsed?.ok) return undefined;
  const value = parsed.value;
  if (value.qualifier === "range") {
    const minimumPriceNaira = wholeNaira(value.minimumMinorUnits);
    const maximumPriceNaira = wholeNaira(value.maximumMinorUnits);
    return minimumPriceNaira && maximumPriceNaira ? constraint(match, { minimumPriceNaira, maximumPriceNaira }) : undefined;
  }
  const amount = wholeNaira(value.minorUnits);
  if (amount === undefined) return undefined;
  return constraint(match, value.qualifier === "floor" ? { minimumPriceNaira: amount } : { maximumPriceNaira: amount });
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

function constraint(
  match: RegExpExecArray,
  bounds: Pick<NigerianPriceConstraint, "minimumPriceNaira" | "maximumPriceNaira">,
): NigerianPriceConstraint {
  return {
    ...bounds,
    matchedText: match[0],
    start: match.index,
    end: match.index + match[0].length,
  };
}

function positiveNaira(value: number | undefined): number | undefined {
  return Number.isSafeInteger(value) && (value ?? 0) > 0 && (value ?? 0) <= 10_000_000_000 ? value : undefined;
}

function formatNaira(value: number): string {
  return new Intl.NumberFormat("en-NG", { maximumFractionDigits: 0 }).format(value);
}
