import { nairaAmountToken, parseLocalMoney } from "../shared/local-values";

export type NigerianPriceConstraint = {
  minimumPriceNaira?: number;
  maximumPriceNaira?: number;
  matchedText: string;
  start: number;
  end: number;
};

const PRICE_RANGE = new RegExp(
  String.raw`(?<![\w/#.\d,+-])(?:\b(?:between|from)\s+)?${nairaAmountToken}\s*(?:-|–|—|\bto\b|\band\b|\breach\b)\s*${nairaAmountToken}(?![/.-]\d)`,
  "gi",
);
const PRICE_BOUND = new RegExp(
  String.raw`\b(under|below|around|max(?:imum)?|up\s+to|less\s+than|at\s+most|(?:not|no)\s+more\s+than|no\s+pass|(?:my\s+)?budget(?:\s+(?:of|is|na))?(?:\s+around)?|i\s+(?:get|have)|above|over|at\s+least|min(?:imum)?|(?:not|no)\s+less\s+than|from)\s*(${nairaAmountToken})(?![/.-]\d)`,
  "gi",
);

export function parseNigerianPriceConstraint(input: string): NigerianPriceConstraint | undefined {
  const searchable = input.replace(/(?:https?:\/\/|www\.)\S+/gi, (url) => " ".repeat(url.length));
  for (const range of searchable.matchAll(PRICE_RANGE)) {
    const parsed = parseLocalMoney(range[0]);
    if (!parsed.ok) {
      if (/^(?:between|from)\b/i.test(range[0]) || parsed.reason !== "missing_unit") return undefined;
      continue;
    }
    if (parsed.value.qualifier !== "range") continue;
    const minimumPriceNaira = wholeNaira(parsed.value.minimumMinorUnits);
    const maximumPriceNaira = wholeNaira(parsed.value.maximumMinorUnits);
    return minimumPriceNaira && maximumPriceNaira ? constraint(range, { minimumPriceNaira, maximumPriceNaira }) : undefined;
  }
  let first: NigerianPriceConstraint | undefined;
  for (const match of searchable.matchAll(PRICE_BOUND)) {
    const amountToken = match[2]!;
    const declaredCurrency = /^\d{3,}(?:\.\d+)?$/.test(amountToken) && !/^i\s/i.test(match[1]!);
    const parsed = parseLocalMoney(match[0], { declaredCurrency });
    if (!parsed.ok || parsed.value.qualifier === "range") continue;
    const amount = wholeNaira(parsed.value.minorUnits);
    if (amount === undefined) continue;
    const current = constraint(match, parsed.value.qualifier === "floor" ? { minimumPriceNaira: amount } : { maximumPriceNaira: amount });
    if (!first) first = current;
    else if (/^\s+and\s+$/i.test(searchable.slice(first.end, current.start)) &&
      (first.minimumPriceNaira === undefined) !== (current.minimumPriceNaira === undefined)) {
      const minimumPriceNaira = first.minimumPriceNaira ?? current.minimumPriceNaira!;
      const maximumPriceNaira = first.maximumPriceNaira ?? current.maximumPriceNaira!;
      if (minimumPriceNaira > maximumPriceNaira) return undefined;
      return { minimumPriceNaira, maximumPriceNaira, start: first.start, end: current.end, matchedText: input.slice(first.start, current.end) };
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
