import { nigerianMobileRules, parseLocalPhone, type PhoneRules } from "./phone";

type Market = {
  locale: string;
  currency: string;
  currencyLabel: RegExp;
  minorScale: bigint;
  shorthand: Readonly<Record<string, bigint>>;
  dateOrder: "day-first" | "month-first";
  timeZone: string;
  phone: PhoneRules;
};

export const nigeria = {
  locale: "en-NG",
  currency: "NGN",
  currencyLabel: /^(?:₦|NGN(?=\s|\d)|N(?=\s*\d)|#)\s*|\s+naira$/gi,
  minorScale: 100n,
  shorthand: { k: 1_000n, thousand: 1_000n, m: 1_000_000n, million: 1_000_000n },
  dateOrder: "day-first",
  timeZone: "Africa/Lagos",
  phone: nigerianMobileRules,
} satisfies Market;

type Result<T, R extends string> = { version: 1; source: string } &
  ({ ok: true; value: T } | { ok: false; reason: R });

function resolved<T>(source: string, value: T) {
  return { version: 1, source, ok: true, value } as const;
}

function unresolved<R extends string>(source: string, reason: R) {
  return { version: 1, source, ok: false, reason } as const;
}

type Period = "hour" | "day" | "week" | "month" | "year";
type Money = { currency: string; period?: Period; needsPeriod: boolean } &
  ({ qualifier: "exact" | "cap" | "floor" | "approximate"; minorUnits: number }
    | { qualifier: "range"; minimumMinorUnits: number; maximumMinorUnits: number });
type MoneyReason = "invalid_amount" | "missing_unit" | "fractional_minor_unit" | "unsafe_amount";

const numberWords = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];
const tensWords = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function writtenGroup(input: string): string {
  if (!input) return input;
  const words = /^(?:(\w+) hundred(?: (?:and )?|$))?(.*)$/.exec(input)!;
  const hundreds = words[1] ? numberWords.indexOf(words[1]) : 0;
  if (hundreds < 0 || hundreds > 9) return input;
  if (!words[2]) return String(hundreds * 100);
  const small = numberWords.indexOf(words[2]);
  if (small >= 0) return String(hundreds * 100 + small);
  const [tens, ones, extra] = words[2].split(/[ -]/);
  const tensIndex = tensWords.indexOf(tens!);
  const onesIndex = ones ? numberWords.indexOf(ones) : 0;
  return tensIndex >= 2 && onesIndex >= 0 && onesIndex < 10 && !extra
    ? String(hundreds * 100 + tensIndex * 10 + onesIndex) : input;
}

const amountToken = /(?<![\w.#])(?:₦\s*|NGN\s*|N\s*|#)?\d(?:[\d,]*\d)?(?:\.\d+)?(?:\s*(?:million|thousand|[km])\b)?(?:\s+naira\b)?(?!\w|[.,]\d)/gi;
const dateToken = /(?<![\w#])(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-](?:\d{4}|\d{2}))(?!\w|\.\d)/g;
const moneyPrefix = /^(?:(?<approx>around|about|like|approximately)|(?<floor>above|over|at least|min(?:imum)?|from|(?:not|no) less than)|(?<cap>under|below|max(?:imum)?(?: (?:rent|budget))?|up to|less than|at most|(?:not|no) more than|nothing pass|no pass|(?:should(?:n['’]t| not)|can(?:not|'t)|not|no) be more than|(?:my )?budget(?: (?:of|is|na))?|i (?:get|have)))\b\s*[:=–—-]?\s*/i;
const moneyLead = new RegExp(moneyPrefix.source.slice(1) + "$", "i");

export function scanLocalValues(source: string) {
  const mask = (text: string) => " ".repeat(text.length);
  const searchable = source.replace(/(?:https?:\/\/|www\.)\S+/gi, mask)
    .replace(/\+?\d(?:[ .-]?\d){9,12}(?!\d)/g, text => isNigerianPhoneDigits(text.replace(/\D/g, "")) ? mask(text) : text);
  const dates = [...searchable.matchAll(dateToken)];
  const text = searchable.replace(dateToken, mask).replace(/(\b(?:annual(?:ly)?|yearly|monthly)\s+from\s+)(?:19|20)\d{2}\b/gi, (_match, cue) => cue + "    ");
  const amounts = [...text.matchAll(amountToken)].map(match => {
    const token = match[0], start = match.index, end = start + token.length;
    const lead = moneyLead.exec(text.slice(Math.max(0, start - 60), start));
    const { labelled, multiplier, digits } = moneyParts(token, nigeria);
    const period = /^(?:\s*\/\s*|\s+(?:(?:per|a)\s+)?)(month(?:ly)?|year(?:ly)?|annual(?:ly)?)\b/i.exec(text.slice(end))?.[1];
    return {
      token, start, end, leadLength: lead?.[0].length ?? 0, prefix: lead?.[0].replace(/[:=–—-]\s*$/, "").trim(),
      qualifier: lead?.groups?.approx ? "approximate" : lead?.groups?.floor ? "floor" : lead?.groups?.cap ? "cap" : "exact",
      period: period ? /^month/i.test(period) ? "month" : "year" : undefined,
      labelled, label: (token.match(/^(?:₦|NGN|N|#)|naira$/i)?.[0])?.toLowerCase(), suffixed: !!multiplier, grouped: digits.includes(","), digits,
      quantity: !labelled && !multiplier && /^\s*-?\s*(?:beds?|bedrooms?|years?|months?|periods?|people|persons?|pieces?|yards?|inches|kg|phones?|kids)\b/i.test(text.slice(end)),
    } as const;
  });
  const values = [];
  for (let i = 0; i < amounts.length; i++) {
    const first = amounts[i]!, next = amounts[i + 1];
    const gap = next ? text.slice(first.end, next.start).trim() : "";
    const between = /\bbetween\s*$/i.exec(text.slice(Math.max(0, first.start - 12), first.start));
    const ranged = next && (/^(?:[-–—]|to|reach)$/i.test(gap) || (/^and$/i.test(gap) && (between || /naira$/i.test(next.token))));
    const start = between ? first.start - between[0].length : first.start - first.leadLength;
    if (/(?<=\w)-$/.test(text.slice(Math.max(first.start - 2, 0), first.start))) continue;
    if (ranged) {
      values.push({ ...first, start, end: next.end, range: next, between: !!between });
      i++;
    } else values.push({ ...first, start, range: undefined, between: false });
  }
  return { dates: dates.map(match => match[0]), amounts: values };
}

function isNigerianPhoneDigits(value: string): boolean {
  return parseLocalPhone(value, nigerianMobileRules).ok ||
    /^(?:0|234)(?:70|71|72|80|81|90|91)\d{8}$/.test(value);
}

function moneyParts(text: string, market: Market) {
  const input = text.trim().toLowerCase();
  const denomination = input.replace(market.currencyLabel, "").trim();
  const suffix = denomination.match(/[a-z]+$/)?.[0];
  const multiplier = suffix && Object.hasOwn(market.shorthand, suffix) ? market.shorthand[suffix] : undefined;
  const digits = multiplier ? denomination.slice(0, -suffix!.length).trimEnd() : denomination;
  return { labelled: denomination !== input, multiplier, digits: writtenGroup(digits) };
}

function minorAmount(
  parts: ReturnType<typeof moneyParts>, market: Market, inherited: bigint | undefined, declared: boolean,
): number | MoneyReason {
  const { digits, labelled, multiplier } = parts;
  if (isNigerianPhoneDigits(digits)) return "invalid_amount";
  if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/.test(digits)) return "invalid_amount";
  const scale = multiplier ?? (labelled && digits.includes(".") ? undefined : inherited);
  if (!labelled && !scale && !declared) return "missing_unit";
  const [whole, decimal = ""] = digits.replaceAll(",", "").split(".");
  const denominator = 10n ** BigInt(decimal.length);
  const numerator = BigInt(whole! + decimal) * market.minorScale * (scale ?? 1n);
  if (numerator % denominator !== 0n) return "fractional_minor_unit";
  const minor = numerator / denominator;
  return minor <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(minor) : "unsafe_amount";
}

export function parseLocalMoney(
  source: string, options: { market?: Market; declaredCurrency?: boolean; salary?: boolean } = {},
): Result<Money, MoneyReason> {
  if (source.length > 100) return unresolved(source, "invalid_amount");
  const market = options.market ?? nigeria;
  let text = source.trim().toLowerCase().replace(/\s+/g, " ");
  const cadence = /\s+(?:(?:per|a) (hour|day|week|month|year)|(hour|dai|week|month|year)ly|annual(?:ly)?)$/.exec(text);
  const period = cadence
    ? (cadence[1] ?? (cadence[2] === "dai" ? "day" : cadence[2]) ?? "year") as Period
    : undefined;
  if (cadence) text = text.slice(0, cadence.index);
  const common = { currency: market.currency, ...(period ? { period } : {}), needsPeriod: !!options.salary && !period };
  const prefix = moneyPrefix.exec(text);
  const rangeText = prefix?.groups?.cap ? text.slice(prefix[0].length) : text;
  const range = /^(?:(?:between|from) )?(.+?)\s*(?:[–—]|(?<=\d|k|m)-(?=[₦#\d\s])|\s-\s|\s(?:to|reach|and)\s)\s*(.+)$/.exec(rangeText);
  // A written number such as “one hundred and fifty thousand” is one amount.
  if (range && (!prefix || !!prefix.groups?.cap || /^from\s/i.test(text)) && !(writtenGroup(range[1]!) !== range[1] && / hundred$/i.test(range[1]!))) {
    const first = moneyParts(range[1]!, market);
    const second = moneyParts(range[2]!, market);
    const declared = !!options.declaredCurrency || [first, second].some(({ digits, labelled }) => labelled || digits.includes(",")) || /\snaira$/i.test(text);
    const low = minorAmount(first, market, second.multiplier, declared);
    const high = minorAmount(second, market, first.multiplier, declared);
    if (typeof low === "number" && typeof high === "number") {
      return resolved(source, { ...common, qualifier: "range", minimumMinorUnits: Math.min(low, high), maximumMinorUnits: Math.max(low, high) });
    }
    return unresolved(source, typeof low === "string" ? low : high as MoneyReason);
  }

  const rawAmount = prefix ? text.slice(prefix[0].length) : text;
  const approximateBudget = prefix?.groups?.cap && /^(?:around|about|like) /.test(rawAmount);
  const parts = moneyParts(approximateBudget ? rawAmount.replace(/^\w+ /, "") : rawAmount, market);
  const declared = !!options.declaredCurrency || (!!prefix && /^(?:\d{1,3}(?:,\d{3})+|\d{4,})(?:\.\d+)?$/.test(parts.digits));
  const minorUnits = minorAmount(parts, market, undefined, declared);
  if (typeof minorUnits === "string") return unresolved(source, minorUnits);
  const qualifier = prefix?.groups?.approx || approximateBudget ? "approximate"
    : prefix?.groups?.floor ? "floor" : prefix?.groups?.cap ? "cap" : "exact";
  return resolved(source, { ...common, qualifier, minorUnits });
}

export function parseLocalMobile(source: string, market: Market = nigeria) {
  const phone = parseLocalPhone(source, market.phone);
  return phone.ok ? resolved(source, { e164: phone.e164 }) : unresolved(source, phone.reason);
}

type LocalDate = { date: string; timeZone: string; time?: string; instant?: string; partOfDay?: string };
type DateReason = "missing_source_time" | "invalid_date" | "invalid_zone" | "past" | "ambiguous_time" | "nonexistent_time" | "missing_time";
type AmbiguousWeekday = {
  version: 1;
  source: string;
  ok: false;
  reason: "ambiguous_date";
  candidates: readonly [string, string];
};
const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const dayMs = 86_400_000;

export function parseLocalDate(
  source: string,
  options: { clock: () => Date | undefined; timeZone?: string; market?: Market; requireTime?: boolean },
): Result<LocalDate, DateReason> | AmbiguousWeekday {
  const now = options.clock();
  if (!now || !Number.isFinite(now.getTime())) return unresolved(source, "missing_source_time");
  const market = options.market ?? nigeria;
  const timeZone = options.timeZone ?? market.timeZone;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat(market.locale, {
      timeZone, calendar: "iso8601", numberingSystem: "latn", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch {
    return unresolved(source, "invalid_zone");
  }
  function localIso(instant: Date): string {
    const fields = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
    return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:${fields.second}`;
  }
  const today = localIso(now).slice(0, 10);
  const text = source.trim().toLowerCase().replace(/\s+/g, " ");
  const timing = /\s+(?:(morning|afternoon|evening)|(?:at )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)$/.exec(text);
  const base = timing ? text.slice(0, timing.index) : text;
  const relative = /^(next )?([a-z]+)$/.exec(base);
  const weekday = weekdays.indexOf(relative?.[2] ?? "");
  let date = base;
  if (base === "today" || base === "tomorrow" || weekday >= 0) {
    const currentDay = new Date(`${today}T00:00:00Z`);
    const dateAfter = (days: number) => new Date(currentDay.getTime() + days * dayMs).toISOString().slice(0, 10);
    if (weekday >= 0) {
      const todayIndex = currentDay.getUTCDay();
      const upcoming = (weekday - todayIndex + 7) % 7;
      const followingWeek = 7 - (todayIndex + 6) % 7 + (weekday + 6) % 7;
      const first = relative?.[1] ? upcoming || 7 : upcoming;
      const second = relative?.[1] ? followingWeek : upcoming || 7;
      if (first !== second) {
        return { ...unresolved(source, "ambiguous_date"), candidates: [dateAfter(first), dateAfter(second)] };
      }
      date = dateAfter(first);
    } else {
      date = dateAfter(base === "today" ? 0 : 1);
    }
  } else {
    const numeric = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})$/.exec(base);
    if (numeric) {
      const [day, month] = market.dateOrder === "day-first" ? [numeric[1]!, numeric[3]!] : [numeric[3]!, numeric[1]!];
      date = `${numeric[4]}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    }
  }
  const checked = new Date(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(checked.getTime()) || checked.toISOString().slice(0, 10) !== date) {
    return unresolved(source, "invalid_date");
  }
  if (date < today) return unresolved(source, "past");
  if (!timing?.[2]) {
    return options.requireTime ? unresolved(source, "missing_time")
      : resolved(source, { date, timeZone, ...(timing?.[1] ? { partOfDay: timing[1] } : {}) });
  }
  let hour = Number(timing[2]);
  const minute = Number(timing[3] ?? 0);
  const meridiem = timing[4];
  if (minute > 59 || (meridiem ? hour < 1 || hour > 12 : hour > 23)) return unresolved(source, "invalid_date");
  if (!meridiem && !timing[3]) return unresolved(source, "ambiguous_time");
  if (meridiem) hour = hour % 12 + (meridiem === "pm" ? 12 : 0);
  const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  const wall = `${date}T${time}:00`;
  const target = Date.parse(`${wall}Z`);
  const candidates = new Set<number>();
  for (const sample of [target - dayMs, target, target + dayMs]) {
    const offset = Date.parse(`${localIso(new Date(sample))}Z`) - sample;
    const candidate = target - offset;
    if (localIso(new Date(candidate)) === wall) candidates.add(candidate);
  }
  if (candidates.size !== 1) return unresolved(source, candidates.size ? "ambiguous_time" : "nonexistent_time");
  const instant = [...candidates][0]!;
  if (instant < now.getTime()) return unresolved(source, "past");
  return resolved(source, { date, timeZone, time, instant: new Date(instant).toISOString() });
}
