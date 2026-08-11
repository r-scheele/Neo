import type { HomesSearchSubscription } from "./homes-searches";

export type HomesInitialDemandCriteria = Partial<Pick<
  HomesSearchSubscription,
  "apartmentType" | "areaLabel" | "maxRentMinorUnits" | "maxRentPeriod" | "moveInStart" | "moveInEnd"
>>;

export function isHomesDemandIntent(value: string): boolean {
  const demand = /\b(?:(?:looking|searching)\s+for|need|find|want|dey\s+find|new\s+home\s+search)\b/i.test(value);
  const home = /\b(?:flat|house|home|place|apartment|studio|self[- ]contained|(?:one|two|three|four|1|2|3|4)[- ]*bed(?:room)?)\b/i.test(value);
  return demand && home;
}

export function isHomesSupplyIntent(value: string): boolean {
  return /\b(?:moving|move)\s+out\b|\b(?:list|listing|share)\b[\s\S]*\b(?:flat|house|home|place|apartment|studio|self[- ]contained|(?:one|two|three|four|1|2|3|4)[- ]*bed(?:room)?)\b/i.test(value);
}

export function extractHomesInitialDemandCriteria(body: string, now: string): HomesInitialDemandCriteria {
  const result: HomesInitialDemandCriteria = {};
  const apartment = body.match(/\b((?:studio|self[- ]contained)|(?:(?:one|two|three|four|1|2|3|4)[- ]*bed(?:room)?)(?:\s+(?:flat|apartment|house|home))?|(?:flat|apartment|house|home))\b/i);
  if (apartment) result.apartmentType = apartment[1].trim();

  const area = body.match(/\b(?:around|in|near|close\s+to)\s+([A-Za-z][A-Za-z0-9 .'-]{1,60}?)(?=\s*(?:[,.;]\s*)?(?:nothing\s+pass|no\s+pass|under|below|max(?:imum)?|budget|up\s+to|when|by|immediately|this\s+month|next\s+month|$))/i);
  if (area) result.areaLabel = area[1].trim();

  const amount = parseNairaBudget(body);
  if (amount) {
    result.maxRentMinorUnits = amount * 100;
    result.maxRentPeriod = /\b(?:month|monthly|per\s+month)\b/i.test(body) ? "monthly" : "annual";
  }

  Object.assign(result, parseMoveWindow(body, now));
  return result;
}

function parseNairaBudget(value: string): number | undefined {
  const normalized = value.replace(/,/g, "");
  const explicit = normalized.match(/(?:₦|NGN\s*)(\d+(?:\.\d+)?)\s*([km])?/i);
  const bounded = normalized.match(/(?:nothing\s+pass|no\s+pass|under|below|max(?:imum)?(?:\s+(?:rent|budget))?|up\s+to|budget(?:\s+(?:is|na))?)\s*(?:is|na|of|[:=-])?\s*(?:₦|NGN\s*)?(\d+(?:\.\d+)?)\s*([km])?/i);
  const match = explicit ?? bounded;
  if (!match) return undefined;
  const multiplier = match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2]?.toLowerCase() === "k" ? 1_000 : 1;
  const amount = Math.round(Number(match[1]) * multiplier);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : undefined;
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
