import type { HomesSearchSubscription } from "./homes-searches";

export type HomesInitialDemandCriteria = Partial<Pick<
  HomesSearchSubscription,
  "apartmentType" | "areaLabel" | "maxRentMinorUnits" | "maxRentPeriod" | "moveInStart" | "moveInEnd"
>>;

export type HomesDemandCriteriaExtraction = {
  criteria: HomesInitialDemandCriteria;
  ambiguousRentBudget?: { amount: number; display: string };
  proximityReference?: string;
};

export function isHomesDemandIntent(value: string): boolean {
  const demand = /\b(?:(?:looking|searching)\s+for|need|find|want|dey\s+find|new\s+home\s+search)\b/i.test(value);
  const home = /\b(?:flat|house|home|place|apartment|studio|self[- ]contained|(?:one|two|three|four|1|2|3|4)[- ]*bed(?:room)?)\b/i.test(value);
  return demand && home;
}

export function isHomesSupplyIntent(value: string): boolean {
  return /\b(?:moving|move)\s+out\b|\b(?:list|listing|share)\b[\s\S]*\b(?:flat|house|home|place|apartment|studio|self[- ]contained|(?:one|two|three|four|1|2|3|4)[- ]*bed(?:room)?)\b/i.test(value);
}

export function extractHomesInitialDemandCriteria(body: string, now: string): HomesInitialDemandCriteria {
  return extractHomesDemandCriteria(body, now, { defaultRentPeriod: "annual" }).criteria;
}

export function extractHomesFollowUpDemandCriteria(
  body: string,
  now: string,
  options: { allowBareBudget?: boolean } = {},
): HomesDemandCriteriaExtraction {
  return extractHomesDemandCriteria(body, now, options);
}

function extractHomesDemandCriteria(
  body: string,
  now: string,
  options: { defaultRentPeriod?: "annual"; allowBareBudget?: boolean },
): HomesDemandCriteriaExtraction {
  const result: HomesInitialDemandCriteria = {};
  const apartment = body.match(/\b((?:studio|self[- ]contained)|(?:(?:one|two|three|four|1|2|3|4)[- ]*bed(?:room)?)(?:\s+(?:flat|apartment|house|home))?|(?:flat|apartment|house|home))\b/i);
  if (apartment) result.apartmentType = apartment[1].trim();

  const directArea = body.match(/\b(?:around|in)\s+([A-Za-z][A-Za-z0-9 ,.'-]{1,60}?)(?=\s*(?:[.!?;]|,\s*(?:(?:and|but)\s+)?(?:it\b|nothing\s+pass|no\s+pass|under|below|max(?:imum)?|budget|up\s+to|when|by|immediately|this\s+month|next\s+month|close|near|within)|\s+(?:nothing\s+pass|no\s+pass|under|below|max(?:imum)?|budget|up\s+to|when|by|immediately|this\s+month|next\s+month|close|near|within)\b|$))/i);
  const proximity = body.match(/\b(?:close|near|nearby)\s+(?:to\s+)?([A-Za-z0-9][A-Za-z0-9 &'-]{0,80}?)(?=\s*(?:[,.!?;]|\band\b|\bwithin\b|$))/i);
  const fallbackArea = directArea ? undefined : proximity;
  const area = directArea?.[1] ?? fallbackArea?.[1];
  if (area) result.areaLabel = area.trim();

  const budget = parseNairaBudget(body, options.allowBareBudget === true);
  const rentPeriod = parseRentPeriod(body) ?? options.defaultRentPeriod;
  let ambiguousRentBudget: HomesDemandCriteriaExtraction["ambiguousRentBudget"];
  if (budget && rentPeriod) {
    result.maxRentMinorUnits = budget.amount * 100;
    result.maxRentPeriod = rentPeriod;
  } else if (budget) {
    ambiguousRentBudget = { amount: budget.amount, display: formatNairaBudget(budget.amount) };
  }

  Object.assign(result, parseMoveWindow(body, now));
  return {
    criteria: result,
    ...(ambiguousRentBudget ? { ambiguousRentBudget } : {}),
    ...(directArea && proximity ? { proximityReference: proximity[1].trim() } : {}),
  };
}

function parseNairaBudget(value: string, allowBareBudget: boolean): { amount: number } | undefined {
  const normalized = value.replace(/,/g, "");
  const explicit = normalized.match(/(?:₦|NGN\s*)(\d+(?:\.\d+)?)\s*([km])?/i);
  const bounded = normalized.match(/(?:nothing\s+pass|no\s+pass|under|below|(?:should(?:n['’]t|\s+not)|can(?:not|'t)|not|no)\s+be\s+more\s+than|max(?:imum)?(?:\s+(?:rent|budget))?|up\s+to|budget(?:\s+(?:is|na))?)\s*(?:is|na|of|[:=-])?\s*(?:₦|NGN\s*)?(\d+(?:\.\d+)?)\s*([km])?/i);
  const bare = allowBareBudget ? normalized.match(/^\s*(\d+(?:\.\d+)?)\s*([km])?(?:\s+(?:a|per)\s+(?:month|year))?\s*$/i) : undefined;
  const match = explicit ?? bounded ?? bare;
  if (!match) return undefined;
  const multiplier = match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2]?.toLowerCase() === "k" ? 1_000 : 1;
  const amount = Math.round(Number(match[1]) * multiplier);
  return Number.isSafeInteger(amount) && amount > 0 ? { amount } : undefined;
}

function parseRentPeriod(value: string): "monthly" | "annual" | undefined {
  if (/\b(?:month|monthly|per\s+month)\b/i.test(value)) return "monthly";
  if (/\b(?:year|yearly|annual|annually|per\s+year)\b/i.test(value)) return "annual";
  return undefined;
}

function formatNairaBudget(amount: number): string {
  if (amount >= 1_000_000 && amount % 1_000_000 === 0) return `₦${amount / 1_000_000}m`;
  if (amount >= 1_000 && amount % 1_000 === 0) return `₦${amount / 1_000}k`;
  return `₦${amount.toLocaleString("en-NG")}`;
}

function parseMoveWindow(value: string, now: string): Pick<HomesSearchSubscription, "moveInStart"> & Partial<Pick<HomesSearchSubscription, "moveInEnd">> | {} {
  const current = new Date(now);
  if (Number.isNaN(current.getTime())) return {};
  const today = current.toISOString().slice(0, 10);
  if (/\b(?:immediately|asap|right\s+away)\b/i.test(value)) return { moveInStart: today };
  if (/\bthis\s+month\b/i.test(value)) return { moveInStart: today, moveInEnd: endOfMonth(current.getUTCFullYear(), current.getUTCMonth()) };
  if (/\bnext\s+month\b/i.test(value)) {
    const start = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1));
    return { moveInStart: start.toISOString().slice(0, 10), moveInEnd: endOfMonth(start.getUTCFullYear(), start.getUTCMonth()) };
  }
  if (/\bjust\s+looking\b/i.test(value)) return { moveInStart: today, moveInEnd: endOfMonth(current.getUTCFullYear(), current.getUTCMonth() + 5) };
  const dates = [...value.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map((match) => match[0]);
  return dates[0] ? { moveInStart: dates[0], ...(dates[1] ? { moveInEnd: dates[1] } : {}) } : {};
}

function endOfMonth(year: number, zeroBasedMonth: number): string {
  return new Date(Date.UTC(year, zeroBasedMonth + 1, 0)).toISOString().slice(0, 10);
}
