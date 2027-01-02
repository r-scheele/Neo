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
  currencyLabel: /^(?:₦|NGN(?=\s|\d)|N(?=\s*\d)|#)\s*|naira$/gi,
  minorScale: 100n,
  shorthand: { k: 1_000n, thousand: 1_000n, m: 1_000_000n, mil: 1_000_000n, mill: 1_000_000n, milion: 1_000_000n, miliion: 1_000_000n, millions: 1_000_000n, millon: 1_000_000n, mln: 1_000_000n, million: 1_000_000n },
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

// The only period pattern. "in a month" and "once a year" are timing, not a price period.
type Period = "hour" | "day" | "week" | "month" | "year";
const periodLead = String.raw`\bper|(?<!\b(?:in|within|once|twice|after)\s)\ban?|\beach|\bevery|\bfor the(?: whole)?`;
const each = String.raw`(?:(?:${periodLead})\s+|\/\s*)`;
const periodWords: [Period, string, string][] = [["month", "monthly", "month|mth"], ["year", String.raw`yearly|annual|annually|p\.a`, "year|yr|annum"], ["week", "weekly", "week"], ["day", "daily", "day"], ["hour", "hourly", "hour"]];
const periods = periodWords.map(([unit, adverb, noun]) => [unit, new RegExp(String.raw`\b(?:${adverb})\b\.?|${each}(?:${noun})\b`, "i")] as const);
const globalPeriods = periods.map(([unit, pattern]) => [unit, new RegExp(pattern, "gi")] as const);

export function localPeriod(text: string): { unit: Period; start: number; end: number } | undefined {
  for (const [unit, pattern] of periods) {
    const match = pattern.exec(text);
    if (match) return { unit, start: match.index, end: match.index + match[0].length };
  }
  return undefined;
}

/** Replaces every period in one pass for each unit, in the order of localPeriod: "p.a month" holds a month, not a year. */
export function replacePeriods(text: string, replacement: (period: string, unit: Period) => string): string {
  return globalPeriods.reduce((rest, [unit, pattern]) => rest.replace(pattern, period => replacement(period, unit)), text);
}

// Months first: "p.a monthly month" holds two months, not a year. Groups: "monthly", "per" and "month".
const nestedPeriods = [periodWords.slice(0, 1), periodWords].map(words => new RegExp(
  String.raw`(\b(?:${words.map(([, adverb]) => adverb).join("|")})\b\.?)|((?:${periodLead})\b|\/)|((?:${words.map(([, , noun]) => noun).join("|")})\b)|\s+|\w+|[^]`, "gi"));

/** Puts spaces in place of every period. The spaces can bring a new period together: "per monthly month" becomes "per month", and then nothing. */
export function maskPeriods(text: string): string {
  if (!localPeriod(text)) return text;
  for (const words of nestedPeriods) {
    const blanks: { start: number; end: number }[] = [];
    let open: number[] = [];
    for (const { 0: word, 1: adverb, 2: opener, 3: noun, index } of text.matchAll(words)) {
      if (opener) open.push(index);
      else if (adverb || (noun && open.length)) {
        const start = adverb ? index : open.pop()!;
        while (blanks.length && blanks.at(-1)!.start >= start) blanks.pop();
        blanks.push({ start, end: index + word.length });
      } else if (word.trim()) open = [];
    }
    let end = 0;
    text = blanks.map(blank => text.slice(end, blank.start) + " ".repeat((end = blank.end) - blank.start)).join("") + text.slice(end);
  }
  return text;
}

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

const smallWritten = `(?:${numberWords.join("|")})`;
const underHundred = `(?:${smallWritten}|(?:${tensWords.filter(Boolean).join("|")})(?:[- ](?:${numberWords.slice(1, 10).join("|")}))?)`;
const writtenToken = new RegExp(String.raw`\b(?:(?:${numberWords.slice(1, 10).join("|")})\s+hundred(?:\s+(?:and\s+)?${underHundred})?|${underHundred})\s+(?:(?:thousand|millions?)(?:\s+naira)?|naira)\b`, "gi");
// A number that fails from its first digit also fails from every later digit, so those are not tried again.
const amountToken = /(?:(?:₦|#|(?<!\w)(?:NGN|N))\s*)?\d(?<!\d,?\d)(?:[\d,]*\d)?(?:\.\d+)?(?:\s*(?:millions?|milion|miliion|millon|mill?|mln|thousand|[km])\b)?(?:\s*naira\b)?(?!\w|\.\d|(?<=\d),\d)/gi;
export function localMoneyTokens(text: string) {
  return [...text.matchAll(amountToken), ...text.matchAll(writtenToken)].sort((a, b) => a.index - b.index);
}

const months = "january february march april may june july august september october november december".split(" ");
const numericDate = /(?<![\w#])(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-](?:\d{4}|\d{2}))(?!\w|\.\d)/g;
const namedDate = new RegExp(String.raw`^\s*(\d{1,2})(?:st|nd|rd|th)?\s+(?:${months.join("|")})(?:\s+\d{4})?\s*(?:[.!?]\s*)?$`, "i");
const moneyLead = new RegExp(String.raw`(?<!\w)(?:(?<approx>around|about|like|approximately|roughly)|(?<name>budget|limit|price|total(?: package)?|(?<rent>rent|upfront))|i (?:get|have)`
  + String.raw`|(?<cap>under|below|less than|up to|at most|max(?:imum)?(?: (?:rent|budget))?)|(?<floor>at least|min(?:imum)?|from)|(?<over>above|over|beyond|more than|exceed(?:ing)?|pass))`
  + String.raw`(?: (?:of|is|na))?\s*(?:[:=–—-]\s*)?$`, "i");
export const negation = /\b(?:no|not|nothing|never|without|cannot|unable|refuse|(?:ca|wo|do|does|did|could|should|would|must|is|are|was|has|have)n['’]?t)\b/i;
export const amountUncertainty = /\b(?:pending|unknown|negotiable|uncertain|unsure|tbc|tbd|maybe|(?:not(?:\s+yet)?|to be)\s+(?:sure|fixed|decided|confirmed|discussed)|or\s+so|(?:i|we)\s+(?:think|guess|suppose)|approximately|roughly|estimated)\b/i;
const spending = String.raw`(?:pay|spend|go|afford|buy|exceed)(?:ing)?`;
const wanting = new RegExp(String.raw`\b(?:${spending}|cost|get|have|want|need|take|be|do|suppose|show|send)\b`, "gi");
const helpers = new RegExp(String.raw`(?:\s|\b(?:${spending}|cost|get|have|be|do|suppose|able|to|ready|willing|fit|show|send|me|us|it|even|anything)\b)+`, "gi");
const clauseJoin = /\b(?:but|and|abeg|please|pls)\b/gi;
const spendingVerb = new RegExp(String.raw`\b${spending}\b`, "gi");
const willing = new RegExp(String.raw`\b(?:can|could|will|fit|mind|(?:ready|willing|able|want|like|love|happy|prepared) to)\s+${spending}\b`, "gi");
const welcome = /\b(?:mind|problem|wahala|issue)\b/gi;

const belief = String.raw`(?:think|believe|expect|suppose|reckon)`;
const spendingStatement = String.raw`(?:(?:(?:i|we)\s+)?(?:can(?:not|['’]?t)?|could(?:n['’]?t)?|will|won['’]?t|fit)\s+)?${spending}`;
const believing = new RegExp(String.raw`\b${belief}\b`, "gi");
const suspendedSpending = new RegExp(String.raw`\b(?:${belief}(?:\s+that)?|can|could|will|fit|cannot|${spending})\s*$`, "i");
const spendingContinuation = new RegExp(String.raw`^\s*(?:that\s+)?${spendingStatement}\b|^\s*(?:more than|less than|above|over|beyond|under|below|at least|at most)\b`, "i");
const standaloneSpending = new RegExp(String.raw`^\s*(?:(?:(?:i|we)\s+)?(?:do not|don['’]?t)\s+${belief}\s+(?:that\s+)?)?${spendingStatement}\s*$`, "i");

const rangeJoin = /^(?:[-–—]|to|reach)$/i;

function standalonePriceClause(text: string): boolean {
  const [first, second, extra] = localMoneyTokens(text);
  if (!first || extra) return false;
  const last = second ?? first;
  const suffix = text.slice(last.index + last[0].length);
  if (!/^[\s,，…\p{Sentence_Terminal}]*(?:(?:please|pls|abeg)[\s,，…\p{Sentence_Terminal}]*)?$/iu.test(suffix)) return false;
  const opening = text.slice(0, first.index);
  const lead = moneyLead.exec(opening);
  const subject = lead ? opening.slice(0, lead.index) : opening;
  const explicitLead = !!lead && (/^\s*(?:(?:(?:my|our|the)\s+)?(?:budget|limit|price)(?:\s+(?:is|na))?\s+)?(?:(?:no|not|nothing|never)\s+)?$/i.test(subject)
    || standaloneSpending.test(subject));
  if (!second) return explicitLead;
  const gap = text.slice(first.index + first[0].length, second.index).trim();
  if (rangeJoin.test(gap)) return explicitLead || !opening.trim();
  if (/^and$/i.test(gap) && /^\s*(?:between|btwn?|within)\s*$/i.test(opening)) return true;
  const secondLead = moneyLead.exec(gap);
  return explicitLead && !!secondLead && /^(?:and|but|,)?\s*$/i.test(gap.slice(0, secondLead.index));
}

function searchMoneyScope(message: string): string {
  // Every piece keeps its length, so a position in the result is the same position in the message.
  const pieces: string[] = [];
  let read = 0, said = "";
  const add = (piece: string) => {
    pieces.push(piece);
    read += piece.length;
    // Only the last words before a bracket matter, and only as words: keep a few, with each run of spaces as one.
    said = (said + piece).replace(/\s+/g, " ").slice(-40);
  };
  // A standalone price can be a separate clause. Side context inside a spending clause cannot add a bound.
  let opening = 0, depth = 0;
  for (const mark of message.matchAll(/[()]/g)) {
    if (mark[0] === "(") {
      if (depth++ === 0) opening = mark.index;
    } else if (depth && --depth === 0) {
      add(message.slice(read, opening));
      const continues = suspendedSpending.test(said);
      const inside = message.slice(opening + 1, mark.index);
      if ((continues && spendingContinuation.test(message.slice(mark.index + 1))) || !standalonePriceClause(inside)) {
        add(" ".repeat(inside.length + 2));
      } else {
        const boundary = continues ? " " : ";";
        add(boundary + inside + boundary);
      }
    }
  }
  if (depth) {
    add(message.slice(read, opening));
    add(" ".repeat(message.length - opening));
  }
  const value = pieces.join("") + message.slice(read);

  const commas = [-1, ...Array.from(value.matchAll(/(?<!\d),|,(?!\d)/g), match => match.index), value.length];
  let joined = "", copied = 0;
  for (let index = 1; index < commas.length - 2; index++) {
    const open = commas[index]!, close = commas[index + 1]!;
    const left = value.slice(commas[index - 1]! + 1, open);
    const middle = value.slice(open + 1, close);
    const right = value.slice(close + 1, commas[index + 2]);
    // Join the two pieces of a spending expression before looking for amounts.
    if (suspendedSpending.test(left) && spendingContinuation.test(right)
      && !/^\s*(?:and|but)\b/i.test(middle) && !spendingContinuation.test(middle)) {
      joined += value.slice(copied, open) + " ".repeat(close + 1 - open);
      copied = close + 1;
      index++; // The next comma now follows a blank, so it cannot join anything.
    }
  }
  return joined + value.slice(copied);
}

type Span = readonly [start: number, end: number];

/** Runs each pattern over the text once, when first asked. An answer is a match that lies completely inside the part asked about. */
class TextMatches {
  /** The last comma that was checked for a refusal before it, with the answer. */
  refusal?: { comma: number; found: ReturnType<typeof refusalBefore> };
  private readonly found = new Map<RegExp, Span[]>();
  constructor(readonly text: string) {}

  first(pattern: RegExp, from: number, to = this.text.length): Span | undefined {
    const spans = this.all(pattern), span = spans[countBefore(spans, from)];
    return span && span[1] <= to ? span : undefined;
  }

  last(pattern: RegExp, from: number, to: number): Span | undefined {
    const spans = this.all(pattern), span = spans[countBefore(spans, to) - 1];
    return span && span[0] >= from ? span : undefined;
  }

  private all(pattern: RegExp): Span[] {
    let spans = this.found.get(pattern);
    if (!spans) {
      this.found.set(pattern, spans = []);
      pattern.lastIndex = 0;
      for (let match = pattern.exec(this.text); match; match = pattern.exec(this.text)) spans.push([match.index, match.index + match[0].length]);
    }
    return spans;
  }
}

function countBefore(spans: Span[], position: number): number {
  let low = 0, high = spans.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (spans[middle]![0] < position) low = middle + 1;
    else high = middle;
  }
  return low;
}

const every = (pattern: RegExp) => new RegExp(pattern, "gi");
const everyPeriod = periods.map(([, pattern]) => every(pattern));
const everyNegation = every(negation), everyUncertainty = every(amountUncertainty);
const sentenceEnd = /[;.!?\n]/g, comma = /,/g, condition = /\bif\b/gi, searchCondition = /\b(?:if|whether)\b/gi;

type Qualifier = "exact" | "cap" | "floor" | "approximate";

const within = (matches: TextMatches, pattern: RegExp, parts: Span[]) => parts.some(([from, to]) => matches.first(pattern, from, to));

// A conjunction inside paired commas does not cut the surrounding clause.
// A new clause or a previous amount does end the scope of the refusal.
function refusalBefore(matches: TextMatches, end: number, opening: number) {
  for (;;) {
    const previous = matches.last(comma, opening, end);
    const start = previous?.[1] ?? opening;
    const fragment = matches.text.slice(start, end);
    if (/^\s*(?:but|and)\b/i.test(fragment) || localMoneyTokens(fragment).length) return undefined;
    const from = matches.last(clauseJoin, start, end)?.[1] ?? start;
    const negative = matches.first(everyNegation, from, end);
    if (negative && (matches.first(spendingVerb, negative[1], end) || matches.first(believing, negative[1], end))) return { from, negative, end };
    if (!previous) return undefined;
    end = previous[0];
  }
}

/**
 * Reads the words that lead into the amount at a position. A minimum needs clear support; an unclear direction is dropped by the caller.
 * The patterns read the text once for all its amounts, so the work grows in step with the length of the text.
 */
function readLead(matches: TextMatches, at: number, after = "", search = false) {
  const { text } = matches;
  // A lead is a few words and perhaps one mark. Only the spaces around the mark can make it long.
  let near = 0;
  if (at > 80) {
    const spoken = text.slice(0, at).trimEnd();
    const words = /[:=–—-]/.test(spoken.slice(-1)) ? spoken.slice(0, -1).trimEnd() : spoken;
    near = Math.max(0, words.length - 80);
  }
  const lead = moneyLead.exec(text.slice(near, at));
  if (!lead || (search && lead.groups!.rent)) return undefined;
  const { approx, cap, floor, over, name } = lead.groups!;
  const start = near + lead.index;
  const opening = matches.last(sentenceEnd, 0, start)?.[1] ?? 0;
  const aside = matches.last(comma, opening, start);
  const join = matches.last(clauseJoin, aside?.[1] ?? opening, start);
  let refused: ReturnType<typeof refusalBefore>;
  if (aside && !join) {
    // Amounts after the same comma share the same refusal.
    if (matches.refusal?.comma !== aside[0]) matches.refusal = { comma: aside[0], found: refusalBefore(matches, aside[0], opening) };
    refused = matches.refusal.found;
  }
  const nearest: Span = [join?.[1] ?? aside?.[1] ?? opening, start];
  // A comma can introduce an aside inside the spending clause. Keep the governing refusal.
  const clause: Span[] = refused ? [[refused.from, refused.end], nearest] : [nearest];
  const negative = refused?.negative ?? matches.first(everyNegation, ...nearest);
  const governed: Span[] = !negative ? [] : refused ? [[negative[1], refused.end], nearest] : [[negative[1], start]];
  const help = negative && !refused ? matches.first(helpers, negative[1]) : undefined;
  const helpersOnly = !!help && help[0] === negative![1] && help[1] >= start;
  let qualifier: Qualifier | "unclear" = approx ? "approximate" : cap ? "cap" : floor ? "floor" : "exact";
  let negated = false;
  if (cap && negative && /^(?:under|below|less than)$/i.test(cap)) {
    if (helpersOnly) {
      qualifier = "floor";
      negated = true;
    }
  } else if ((over || floor) && negative && !within(matches, welcome, governed)) {
    if (over && (within(matches, wanting, governed) || (helpersOnly && !text.slice(negative[1], start).trim()))) {
      qualifier = "cap";
      negated = helpersOnly;
    } else qualifier = "unclear";
  } else if (over) {
    qualifier = /^\s+no\s*[.!?]*$/i.test(after) ? "cap" : /^(?:exceed|pass)/i.test(over) || within(matches, search ? searchCondition : condition, clause) || /^\s*(?:is|na|be|are)\b/i.test(after)
      || (within(matches, spendingVerb, clause) && !within(matches, willing, clause)) ? "unclear" : "floor";
  }
  if (qualifier === "floor" && within(matches, everyUncertainty, clause)) qualifier = "unclear";
  return { qualifier, named: !!name, length: at - start + (negated ? start - negative![0] : 0) };
}

// Looks back from one position only: "2 to", "2 rooms to".
const countedTo = /(?<=\d\s?[a-z]*\s+to)/iy;

export function scanLocalValues(source: string, mode?: "search" | "reply" | "listing") {
  const reply = mode === "reply" || mode === "listing", search = mode === "search";
  const minimum = search ? 100 : 1000;
  const mask = (text: string) => " ".repeat(text.length);
  const searchable = source.replace(/(?:https?:\/\/|www\.)\S+/gi, mask)
    .replace(/(?<!\d)(?:\+?234[ .-]?|0)(?:70|71|72|80|81|90|91)(?:[ .-]?\d){8}(?!\d)/g, mask);
  const dates = [...searchable.matchAll(numericDate)].map(match => match[0]);
  if (namedDate.test(searchable)) dates.push(searchable.trim().replace(/[.!?]$/, ""));
  const undated = searchable.replace(numericDate, mask).replace(namedDate, mask);
  const text = search ? searchMoneyScope(undated) : undated;
  const matches = new TextMatches(text);
  const alone = reply && /^\s*\d+(?:\.\d+)?[.!?]?\s*$/.test(text);
  const found = localMoneyTokens(text).flatMap(match => {
    const token = match[0], at = match.index, end = at + token.length;
    const before = text.slice(search ? 0 : Math.max(0, at - 80), at), after = text.slice(end);
    const lead = search ? readLead(matches, at, after, true) : readLead(new TextMatches(before), before.length, after);
    countedTo.lastIndex = before.length;
    if (!lead && /[\w.#]$|\d,$/.test(before.slice(-2)) && !countedTo.test(before)) return [];
    const { labelled, multiplier, digits } = moneyParts(token, nigeria);
    if (isNigerianPhoneDigits(digits) || (!labelled && /m$/i.test(token) && /^\s+(?:from|away|off|apart|outside|inside|of|walk|radius|drive|square|to(?!\s+[₦#\d]))\b/i.test(after))) return [];
    // A written scale might be a count. Keep the token for ranges, but require money evidence to use it alone.
    const written = /^[a-z]/i.test(token) && !labelled;
    const explicit = labelled || (!!multiplier && (!written || !!lead || reply));
    if (!explicit && /^(?:19|20)\d{2}$/.test(digits)) return [];
    const size = Number(digits.replaceAll(",", "")), grouped = digits.includes(",");
    // The same choice as localPeriod: a month anywhere later comes before a nearer year.
    let period: Span | undefined;
    for (const unit of everyPeriod) if ((period = matches.first(unit, end))) break;
    const attached = !!period && /^[\s,(]*(?:for\s+)?$/i.test(text.slice(end, period[0]));
    const bound = !!lead && (search || lead.named || lead.qualifier === "cap");
    if (token.startsWith("#") && !lead && !search && !(reply && size >= 1000) && before.trim()) return [];
    const zero = mode === "listing" && size === 0;
    const plain = zero || (size >= minimum && (bound || attached || reply));
    return [{ token, at, end, start: at - (lead?.length ?? 0), lead: !!lead, qualifier: lead?.qualifier ?? "exact" as const,
      explicit, clear: bound || attached, evidence: explicit || plain || alone, grouped, declared: plain || grouped }];
  });
  const values = [];
  const explicit = found.some(amount => amount.explicit);
  for (let i = 0; i < found.length; i++) {
    const first = found[i]!, next = found[i + 1];
    if (/\w-$/.test(text.slice(Math.max(0, first.at - 2), first.at))) continue;
    const gap = next ? text.slice(first.end, next.at).trim() : "";
    const between = /\b(?:between|btwn?|within)(?:\s+(?:like|about|around|approximately))?\s*$/i.exec(text.slice(Math.max(0, first.at - 34), first.at));
    const ranged = next && (rangeJoin.test(gap) ||
      (/^and$/i.test(gap) && (between || (first.explicit && next.explicit && (first.qualifier === "approximate" || (search && !first.lead))))));
    if (ranged && (first.evidence || next.evidence || (first.grouped && next.grouped))) {
      values.push({ ...first, start: between ? first.at - between[0].length : first.start, end: next.end, range: true,
        money: parseLocalMoney(`${first.token} to ${next.token}`, { declaredCurrency: first.declared || next.declared }) });
      i++;
    } else if (first.evidence && (!explicit || first.explicit || first.clear)) {
      values.push({ ...first, range: false, money: parseLocalMoney(first.token, { declaredCurrency: first.declared }) });
    }
  }
  return { dates, amounts: values, text };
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
  const cadence = localPeriod(text);
  const period = cadence?.end === text.length ? cadence.unit : undefined;
  if (period) text = text.slice(0, cadence!.start).trimEnd();
  const common = { currency: market.currency, ...(period ? { period } : {}), needsPeriod: !!options.salary && !period };
  const words = /^[a-z'’ ]*(?=\s*(?:₦|#|\d|ngn\s*\d|n\s*\d))|^(?:[a-z'’]+ )*?(?=(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|\w+ty)\b)/.exec(text)?.[0] ?? "";
  const lead = readLead(new TextMatches(words), words.length);
  const rawAmount = lead ? text.slice(words.length) : text;
  const rangeText = lead ? rawAmount : text.replace(/^between /, "");
  const range = /^(.+?)\s*(?:[–—]|(?<=\d|k|m)-(?=[₦#\d\s])|\s-\s|\s(?:to|reach|and)\s)\s*(.+)$/.exec(rangeText);
  // A written number such as “one hundred and fifty thousand” is one amount.
  if (range && !(writtenGroup(range[1]!) !== range[1] && / hundred$/i.test(range[1]!))) {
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

  const parts = moneyParts(rawAmount, market);
  const declared = !!options.declaredCurrency || (!!lead && /^(?:\d{1,3}(?:,\d{3})+|\d{4,})(?:\.\d+)?$/.test(parts.digits));
  const minorUnits = minorAmount(parts, market, undefined, declared);
  if (typeof minorUnits === "string") return unresolved(source, minorUnits);
  const qualifier = lead?.qualifier ?? "exact";
  if (qualifier === "unclear") return unresolved(source, "invalid_amount");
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
    } else {
      const named = /^(\d{1,2})(?:st|nd|rd|th)? ([a-z]+)(?: (\d{4}))?$/.exec(base);
      const month = months.indexOf(named?.[2] ?? "") + 1;
      if (named && month) {
        const day = `${String(month).padStart(2, "0")}-${named[1]!.padStart(2, "0")}`;
        const year = named[3] ?? String(Number(today.slice(0, 4)) + Number(day < today.slice(5)));
        date = `${year}-${day}`;
      }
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
