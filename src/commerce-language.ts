export type NigerianPriceConstraint = {
  minimumPriceNaira?: number;
  maximumPriceNaira?: number;
  matchedText: string;
  start: number;
  end: number;
};

const PRICE_AMOUNT = String.raw`(?:₦|#|ngn\s*)?([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(k|m|thousand|million)?`;
const PRICE_RANGE_PATTERN = new RegExp(
  String.raw`(?:\b(?:between|from)\s+)?${PRICE_AMOUNT}\s*(?:-|–|—|to|and|reach)\s*${PRICE_AMOUNT}\b`,
  "i",
);
const PRICE_CEILING_PATTERN = new RegExp(
  String.raw`\b(?:under|below|around|max(?:imum)?|up\s+to|less\s+than|at\s+most|not\s+more\s+than|no\s+more\s+than|no\s+pass|(?:my\s+)?budget(?:\s+(?:of|is|na|around))?|i\s+(?:get|have))\s*(?:₦|#|ngn\s*)?([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(k|m|thousand|million)?\b`,
  "i",
);
const PRICE_FLOOR_PATTERN = new RegExp(
  String.raw`\b(?:above|over|at\s+least|min(?:imum)?|not\s+less\s+than|no\s+less\s+than|from)\s*(?:₦|#|ngn\s*)?([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(k|m|thousand|million)?\b`,
  "i",
);

export function parseNigerianPriceConstraint(input: string): NigerianPriceConstraint | undefined {
  const range = PRICE_RANGE_PATTERN.exec(input);
  if (range && looksMonetary(range[0])) {
    const sharedSuffix = range[2] || range[4];
    const first = parseNaira(range[1], range[2] || sharedSuffix);
    const second = parseNaira(range[3], range[4] || sharedSuffix);
    if (first !== undefined && second !== undefined) {
      return constraint(range, {
        minimumPriceNaira: Math.min(first, second),
        maximumPriceNaira: Math.max(first, second),
      });
    }
  }

  const floor = PRICE_FLOOR_PATTERN.exec(input);
  if (floor) {
    const minimumPriceNaira = parseNaira(floor[1], floor[2]);
    if (minimumPriceNaira !== undefined) return constraint(floor, { minimumPriceNaira });
  }

  const ceiling = PRICE_CEILING_PATTERN.exec(input);
  if (ceiling) {
    const maximumPriceNaira = parseNaira(ceiling[1], ceiling[2]);
    if (maximumPriceNaira !== undefined) return constraint(ceiling, { maximumPriceNaira });
  }

  return undefined;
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

function looksMonetary(value: string): boolean {
  return /(?:₦|#|\bngn\b|\b[0-9][0-9,.]*\s*(?:k|m|thousand|million)\b|[0-9],[0-9]{3})/i.test(value);
}

function parseNaira(value: string | undefined, suffix: string | undefined): number | undefined {
  const amount = Number((value ?? "").replaceAll(",", ""));
  if (!Number.isFinite(amount) || amount <= 0) return undefined;

  const normalizedSuffix = suffix?.toLowerCase();
  const multiplier = normalizedSuffix === "k" || normalizedSuffix === "thousand"
    ? 1_000
    : normalizedSuffix === "m" || normalizedSuffix === "million"
      ? 1_000_000
      : 1;
  return positiveNaira(Math.round(amount * multiplier));
}

function positiveNaira(value: number | undefined): number | undefined {
  return Number.isSafeInteger(value) && (value ?? 0) > 0 && (value ?? 0) <= 10_000_000_000 ? value : undefined;
}

function formatNaira(value: number): string {
  return new Intl.NumberFormat("en-NG", { maximumFractionDigits: 0 }).format(value);
}
